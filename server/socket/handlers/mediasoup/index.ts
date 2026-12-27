// server/socket/handlers/mediasoup/index.ts
// Socket handler kaydı — tüm SFU event'lerini bağlar
//
// Bölünme (Sprint 44):
//   types.ts   — tip tanımları
//   config.ts  — env-driven yapılandırma
//   workers.ts — worker havuzu başlatma & yönetim
//   rooms.ts   — room/peer CRUD, transport factory, cleanup
//   index.ts   — socket handler kaydı (bu dosya)

import { randomBytes } from 'node:crypto';
import * as sfuRegistry from '../../../lib/sfuRegistry';
import { getRtcIceConfig } from '../../../lib/turnConfig';
import { watchEstimate } from './estimateWatch';
import { sfuRooms, sfuPeers, getOrCreateRoom, createWebRtcTransport, getRoomPeerList, cleanupPeer, RoomOwnedElsewhereError } from './rooms';
import { detachActivitiesForVoiceChannel } from '../../activityDetach';
import type { BridgeSocket, BridgeIO, BridgeUser, SfuPeer, RtpCapabilities, DtlsParameters, RtpParameters } from './types';
// Sprint 120: A3 — Merkezi simulcast encoding config'den import
import { normalizeProducerRtpParameters } from './encodings';
import { announceVideoCodecs } from './codecs';
import { SEND_LIMITS } from './config';
// Channel rooms: ./authority (membership, permissions, lifecycle). Group-DM rooms: GroupDms.
import { GroupDms } from '../../../db/repositories';

import logger from '../../../lib/logger';
import { isolateSocketHandler } from '../../handlerIsolation';
import { isStageParticipant, isStageSpeaker } from '../stage';
import { authorizeChannelMediaRoom } from './authority';
import { isServerMuted } from '../../../lib/voiceModeration';
import { armMediaExpiryEviction } from '../../mediaExpiryEviction';

export { initMediasoup, isSFUReady } from './workers';
export { sfuRooms, sfuPeers, cleanupRoom } from './rooms';

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128;
}

function isBoundedRtpObject(value: unknown, requireCodecs = false): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rtp = value as { codecs?: unknown; encodings?: unknown; headerExtensions?: unknown };
  if (requireCodecs && !Array.isArray(rtp.codecs)) return false;
  if (rtp.codecs !== undefined && (!Array.isArray(rtp.codecs) || rtp.codecs.length > 32)) return false;
  if (rtp.encodings !== undefined && (!Array.isArray(rtp.encodings) || rtp.encodings.length > 8)) return false;
  if (rtp.headerExtensions !== undefined && (!Array.isArray(rtp.headerExtensions) || rtp.headerExtensions.length > 64)) return false;
  return true;
}

type SfuOperation = 'capabilities' | 'join' | 'create-transport' | 'connect-transport' | 'produce' | 'consume' | 'resume-consumer';

function boundedRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9:_-]{1,96}$/.test(value) ? value : undefined;
}

function emitSfuError(
  socket: BridgeSocket,
  operation: SfuOperation,
  requestId: unknown,
  code: string,
  message: string,
  retryAfterMs?: number,
): void {
  socket.emit('sfu:error', {
    operation,
    ...(boundedRequestId(requestId) ? { requestId: boundedRequestId(requestId) } : {}),
    code,
    message,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

// A brand-new room cannot be claimed while the registry settles after a fresh
// start or registry loss (lib/sfuRegistry.ts). The refusal is temporary: the
// client asks again after this hint instead of treating the room as unavailable.
const SETTLING_RETRY_AFTER_MS = 1_000;
function isRegistrySettling(error: unknown): boolean {
  // By name: the registry module can be replaced in isolated tests.
  return error instanceof Error && error.name === 'SfuRegistrySettlingError';
}
function emitSettling(socket: BridgeSocket, operation: SfuOperation, requestId: unknown): void {
  emitSfuError(socket, operation, requestId, 'SETTLING',
    'Ses odası birkaç saniye içinde hazır olacak; yeniden deneniyor.', SETTLING_RETRY_AFTER_MS);
}

// `err` is pino's serialized key: an Error under any other key is written as
// `{}` (measured: 2026-12-02 lab, `detail: {}` hid SFU_NODE_ID_CONFLICT).
function logSfuFailure(operation: SfuOperation, error: unknown): void {
  logger.error({ operation, err: error }, '[SFU] signaling operation failed');
}

// ── MEDIA-11: geçici sinyal kaybı canlı medya oturumunu yıkmamalı ─────────────
//
// ÖLÇÜLEN KUSUR (paired-10/3.31.0 yavaş çevrimler; lab-second çevrim 4): 64
// kbit/s sıkışma sırasında Socket.IO kalp atışı açlığa düşüyor; sunucu
// disconnect'te peer'i ANINDA yıkıyor. Oysa ICE/DTLS/SRTP medya yolu sağlıklı
// ve sıkışma temizlendikten ~1 s sonra toparlanıyor (firstProbeAtB=1020ms);
// video ancak yıkım+yeniden kurulum (12-20 s) sonrası dönüyor.
//
// Geçici nedenler ('ping timeout', 'transport close', 'transport error')
// cleanup'ı bir grace penceresine erteler; istemci pencere içinde RESUME join
// ile dönerse sağ kalan peer yeni sokete re-key edilir (bkz. sfuJoinHandler).
export const SFU_DISCONNECT_GRACE_MS = 15_000;
const TRANSIENT_DISCONNECT_REASONS = new Set(['transport close', 'transport error', 'ping timeout']);
const disconnectGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const peerSignalingSockets = new WeakMap<SfuPeer, BridgeSocket>();
const peerResumeTokens = new WeakMap<SfuPeer, string>();

/**
 * Defer a transient-disconnect peer cleanup by the grace window. The timer is
 * cancelled by a resume join (the peer survives) and is a no-op if any direct
 * cleanup path (eviction, leave, replacement, ownership transfer) already
 * removed the peer: cleanupPeer re-reads the live map.
 */
function scheduleDisconnectGrace(socketId: string, io: BridgeIO, peer: SfuPeer): void {
  cancelDisconnectGrace(socketId);
  const channelId = peer.channelId;
  const serverId = peer.serverId ?? undefined;
  const timer = setTimeout(() => {
    disconnectGraceTimers.delete(socketId);
    if (sfuPeers.get(socketId) === peer) {
      void cleanupPeer(socketId, io, channelId, serverId).catch(err => {
        logger.error({ err, event: 'sfu.disconnect_grace_cleanup_failed' }, '[SFU] Disconnected peer cleanup failed.');
      });
    }
  }, SFU_DISCONNECT_GRACE_MS);
  timer.unref?.();
  disconnectGraceTimers.set(socketId, timer);
}

/** Cancel a pending grace cleanup (a resume join owns the peer again). */
function cancelDisconnectGrace(socketId: string): void {
  const timer = disconnectGraceTimers.get(socketId);
  if (timer !== undefined) clearTimeout(timer);
  disconnectGraceTimers.delete(socketId);
}

/** @internal Test ortamında grace zamanlayıcılarını sıfırlar. */
export function _resetDisconnectGraceForTest(): void {
  for (const timer of disconnectGraceTimers.values()) clearTimeout(timer);
  disconnectGraceTimers.clear();
}

// ── registerSFUHandlers ───────────────────────────────────────────────────────

export function registerSFUHandlers(
  socket: BridgeSocket,
  io:     BridgeIO,
  user:   BridgeUser
): void {
  // A socket may have one canonical SFU join attempt at a time. Newer joins or
  // an explicit leave invalidate older asynchronous authorization/registry work.
  let sfuJoinGeneration = 0;
  // A disconnect permanently invalidates every in-flight request on this socket.
  // Socket.IO may still finish DB/mediasoup promises after its disconnect event.
  let sfuDisconnected = socket.connected === false;
  const isMediaSocketConnected = (): boolean => !sfuDisconnected && socket.connected !== false;
  // Socket.IO adapter leave() can be asynchronous. A replacement join must not
  // publish room membership until a prior leave has fully finished.
  let sfuLeaveInFlight: Promise<void> | null = null;
  // The previous join's adapter leave must also finish before another join
  // publishes membership. Generation checks alone cannot undo a late leave().
  let sfuJoinCleanupInFlight: Promise<void> | null = null;
  // Socket.IO adapters may resolve join() after the socket has changed rooms.
  // The next join/leave must wait for the prior adapter operation AND its
  // stale-membership rollback, not merely for the native join() promise.
  let sfuAdapterJoinInFlight: Promise<void> | null = null;
  const isCurrentJoin = (generation: number): boolean =>
    isMediaSocketConnected() && generation === sfuJoinGeneration;

  // A failed Socket.IO adapter leave can leave private voice membership active
  // even after JavaScript peer cleanup. Disconnect to revoke room access.
  async function leaveAdapterRoomOrDisconnect(channelId: string): Promise<void> {
    try {
      await socket.leave(`voice:${channelId}`);
    } catch (leaveErr) {
      logger.warn({ detail: leaveErr, event: 'sfu.adapter.leave_failed' },
        '[SFU] Adapter voice-room leave failed; disconnecting socket.');
      try { socket.disconnect(true); } catch (disconnectErr) {
        logger.error({ detail: disconnectErr, event: 'sfu.adapter.disconnect_failed' },
          '[SFU] Socket disconnect after adapter leave failure also failed.');
      }
      throw leaveErr;
    }
  }

  /**
   * Resolve media-room authority from server-side state. A client may name a
   * room, but it never gets to assert which server owns it or whether it may
   * connect/speak there. Group-DM rooms use the group membership table; normal
   * voice/stage rooms use the canonical channel permission resolver.
   */
  async function authorizeMediaRoom(
    channelId: string,
    claimedServerId: string | null | undefined,
    requireSpeak = false,
  ): Promise<{ serverId: string | null; isGroup: boolean; channelType: 'voice' | 'stage' | 'group' } | null> {
    if (!channelId) return null;

    const channelAuthority = await authorizeChannelMediaRoom(user._id, channelId, claimedServerId, requireSpeak);
    if (channelAuthority !== 'no-channel') return channelAuthority;

    // Group-DM SFU rooms do not have a channels row. They are authorized by
    // explicit group membership and never accept a claimed server id.
    if (claimedServerId) return null;
    const groupMember = await GroupDms.findMember(channelId, user._id).catch(() => null);
    return groupMember ? { serverId: null, isGroup: true, channelType: 'group' } : null;
  }

  function requireOwnPeerChannel(clientChannelId?: string): SfuPeer | null {
    const peer = sfuPeers.get(socket.id) ?? null;
    if (!peer) return null;
    if (clientChannelId && clientChannelId !== peer.channelId) return null;
    return peer;
  }

  // The native mediasoup APIs below are asynchronous. A peer may leave, be
  // revoked, or move to a replacement room while a transport/producer/consumer
  // is being created. Never attach or announce the returned native object to
  // a superseded session; close it instead.
  function isCurrentMediaSession(peer: SfuPeer, room: NonNullable<ReturnType<typeof sfuRooms.get>>): boolean {
    return isMediaSocketConnected() &&
      sfuPeers.get(socket.id) === peer &&
      sfuRooms.get(peer.channelId) === room &&
      room.peers.get(socket.id) === peer;
  }

  // ── sfu:get-rtp-capabilities ─────────────────────────────────────────────
  socket.on('sfu:get-rtp-capabilities', isolateSocketHandler(socket, 'sfu:get-rtp-capabilities', async ({ channelId, requestId }: { channelId: string; requestId?: string }) => {
    try {
      if (!isBoundedId(channelId)) {
        return emitSfuError(socket, 'capabilities', requestId, 'INVALID_ROOM', 'Medya odası isteği geçersiz.');
      }
      if (!isMediaSocketConnected()) return;
      const authority = await authorizeMediaRoom(channelId, null);
      if (!isMediaSocketConnected()) return;
      const authorized = authority &&
        (authority.channelType !== 'stage' || await isStageParticipant(channelId, user._id));
      if (!isMediaSocketConnected()) return;
      if (!authorized) {
        return emitSfuError(socket, 'capabilities', requestId, 'FORBIDDEN', 'Bu medya odasına erişilemiyor.');
      }
      const room = await getOrCreateRoom(channelId);
      if (!isMediaSocketConnected()) return;
      socket.emit('sfu:rtp-capabilities', { requestId: boundedRequestId(requestId), rtpCapabilities: room.router.rtpCapabilities, limits: SEND_LIMITS });
    } catch (e: unknown) {
      if (!isMediaSocketConnected()) return;
      // RTP capabilities are the FIRST SFU request a client makes. If another
      // node already owns the room, treating ownership as a generic error makes
      // the later `sfu:join` redirect unreachable. Emit the same canonical
      // redirect contract here so the client can establish a signaling socket
      // directly to the owner before any mediasoup transport is created.
      if (e instanceof RoomOwnedElsewhereError) {
        socket.emit('sfu:redirect', {
          channelId,
          requestId: boundedRequestId(requestId),
          ownerNodeId: e.ownerNodeId,
          message: "Bu ses odası başka bir sunucu node'unda çalışıyor. Sahip node'a bağlanılıyor…",
        });
        return;
      }
      if (isRegistrySettling(e)) return emitSettling(socket, 'capabilities', requestId);
      logSfuFailure('capabilities', e);
      emitSfuError(socket, 'capabilities', requestId, 'UNAVAILABLE', 'Ses altyapısı şu anda kullanılamıyor.');
    }
  }));

  // ── sfu:join / sfu:group-join ────────────────────────────────────────────
  async function sfuJoinHandler({
    channelId, serverId, rtpCapabilities, requestId, replaces, resume, resumeToken,
  }: { channelId: string; serverId: string | null; rtpCapabilities: RtpCapabilities; requestId?: string; replaces?: unknown; resume?: unknown; resumeToken?: unknown }): Promise<void> {
    const generation = ++sfuJoinGeneration;
    if (!isCurrentJoin(generation)) return;
    // A provisional peer is installed before the final permission, expiry and
    // TURN checks. Any failure after adapter join must roll back *that peer*
    // before reporting JOIN_FAILED. Never clean up a replacement by socket ID.
    let provisionalPeer: SfuPeer | null = null;
    let joinAcknowledged = false;
    try {
      if (!isBoundedId(channelId) || (serverId !== null && serverId !== undefined && !isBoundedId(serverId)) ||
          !isBoundedRtpObject(rtpCapabilities)) {
        emitSfuError(socket, 'join', requestId, 'INVALID_JOIN', 'Ses kanalına katılma isteği geçersiz.');
        return;
      }
      const authority = await authorizeMediaRoom(channelId, serverId);
      if (!authority || (authority.channelType === 'stage' && !await isStageParticipant(channelId, user._id))) {
        if (isCurrentJoin(generation)) emitSfuError(socket, 'join', requestId, 'FORBIDDEN', 'Bu medya odasına katılma yetkiniz yok.');
        return;
      }
      if (!isCurrentJoin(generation)) return;
      const actualServerId = authority.serverId;

      // Do not pre-redirect based on the room key alone. An abandoned room
      // can retain its Redis key for up to ROOM_LEASE_TTL_SECONDS even after
      // the owner's short-lived node lease has expired. isLocalRoom() only
      // examines the room key, so using it here strands clients on a dead
      // node and prevents CLAIM_LUA from taking ownership of the abandoned
      // room. getOrCreateRoom() performs the authoritative *atomic* claim:
      // it redirects to a still-live remote owner, safely takes over an
      // expired owner, and fails closed if Redis cannot be reached.
      // An already-live local router is different: if Redis now names a
      // *different* owner, do not admit more peers onto this stale router
      // while its heartbeat/watchdog is invalidating it. This is only a
      // safeguard for existing local rooms, never a gate on claiming an
      // unallocated room whose former owner's node lease may have expired.
      if (sfuRooms.has(channelId) || resume === true) {
        const localOwnerStillValid = await sfuRegistry.isLocalRoom(channelId);
        if (!isCurrentJoin(generation)) return;
        if (!localOwnerStillValid) {
          const owner = await sfuRegistry.getRoomOwner(channelId);
          if (!isCurrentJoin(generation)) return;
          socket.emit('sfu:redirect', {
            channelId,
            requestId: boundedRequestId(requestId),
            ownerNodeId: owner,
            message: "Bu ses odası başka bir sunucu node'unda çalışıyor. Yeniden bağlanılıyor…",
          });
          return;
        }
      }

      let room = sfuRooms.get(channelId);
      try {
        if (resume !== true) room = await getOrCreateRoom(channelId);
      } catch (err) {
        if (err instanceof RoomOwnedElsewhereError) {
          if (isCurrentJoin(generation)) {
            socket.emit('sfu:redirect', {
              channelId,
              requestId: boundedRequestId(requestId),
              ownerNodeId: err.ownerNodeId,
              message: "Bu ses odası başka bir sunucu node'unda çalışıyor. Yeniden bağlanılıyor…",
            });
          }
          return;
        }
        if (isRegistrySettling(err)) {
          if (isCurrentJoin(generation)) emitSettling(socket, 'join', requestId);
          return;
        }
        throw err;
      }
      if (!isCurrentJoin(generation)) return;
      if (!room) {
        emitSfuError(socket, 'join', requestId, 'RESUME_UNAVAILABLE', 'Ses oturumu kurtarılamadı; yeniden katılınıyor.');
        return;
      }
      const resumeRoom = room;
      // A previous Socket.IO adapter join can still be completing even after
      // its SFU join generation has been superseded. Wait until it has either
      // committed or been rolled back before handling a replacement peer.
      if (sfuAdapterJoinInFlight) {
        try { await sfuAdapterJoinInFlight; } catch { /* previous join failed closed */ }
        if (!isCurrentJoin(generation)) return;
      }
      // A preceding sfu:leave may still be in the Socket.IO adapter. Without
      // this barrier its late completion could remove the new join's room
      // membership, or cleanupPeer could delete the replacement peer.
      if (sfuLeaveInFlight) {
        await sfuLeaveInFlight;
        if (!isCurrentJoin(generation)) return;
      }
      if (sfuJoinCleanupInFlight) {
        await sfuJoinCleanupInFlight;
        if (!isCurrentJoin(generation)) return;
      }

      // ── MEDIA-11: session resume (transient signaling loss) ────────────────
      // A client that lost only its signaling socket asks to RESUME the
      // session it names in `replaces`. The surviving peer (kept alive by the
      // disconnect grace) is re-keyed to this socket instead of being
      // destroyed, so its transports/producers/consumers — and the media
      // estimate that already recovered on the wire — never restart from
      // zero. Measured without this path (paired-10/3.31.0 slow cycles,
      // lab-second cycle 4): teardown + rebuild delayed video by 12-20 s
      // after a 64 kbit/s squeeze while the media path was healthy at ~1 s.
      if (resume === true) {
        const previousId = isBoundedId(replaces) && replaces !== socket.id ? replaces : '';
        const stale = sfuPeers.get(previousId);
        const grace = disconnectGraceTimers.get(previousId);
        const ownsGrace = (): boolean => grace !== undefined && disconnectGraceTimers.get(previousId) === grace &&
          sfuPeers.get(previousId) === stale && sfuRooms.get(channelId) === resumeRoom && resumeRoom.peers.get(previousId) === stale &&
          !sfuPeers.has(socket.id);
        if (!stale || stale.userId !== user._id || stale.channelId !== channelId ||
            typeof resumeToken !== 'string' || peerResumeTokens.get(stale) !== resumeToken || !ownsGrace()) {
          emitSfuError(socket, 'join', requestId, 'RESUME_UNAVAILABLE', 'Ses oturumu kurtarılamadı; yeniden katılınıyor.');
          return;
        }
        let refused = false;
        const adapterJoin = (async (): Promise<void> => {
          let committed = false;
          try {
            await socket.join(`voice:${channelId}`);
            if (!isCurrentJoin(generation)) return;
            await armMediaExpiryEviction(io, channelId, actualServerId);
            const latest = await authorizeMediaRoom(channelId, actualServerId);
            refused = !latest || (latest.channelType === 'stage' && !await isStageParticipant(channelId, user._id));
            if (!isCurrentJoin(generation) || refused || !ownsGrace()) return;
            cancelDisconnectGrace(previousId);
            sfuPeers.delete(previousId);
            resumeRoom.peers.delete(previousId);
            sfuPeers.set(socket.id, stale);
            resumeRoom.peers.set(socket.id, stale);
            peerSignalingSockets.set(stale, socket);
            provisionalPeer = stale;
            socket.currentVoiceChannel = channelId;
            socket.currentVoiceServer = actualServerId;
            committed = true;
          } finally {
            if (!committed) await leaveAdapterRoomOrDisconnect(channelId);
          }
        })();
        sfuAdapterJoinInFlight = adapterJoin;
        try { await adapterJoin; } finally {
          if (sfuAdapterJoinInFlight === adapterJoin) sfuAdapterJoinInFlight = null;
        }
        if (!isCurrentJoin(generation)) return;
        if (sfuPeers.get(socket.id) !== stale) {
          emitSfuError(socket, 'join', requestId, refused ? 'FORBIDDEN' : 'RESUME_UNAVAILABLE',
            refused ? 'Bu medya odasına katılma yetkiniz yok.' : 'Ses oturumu kurtarılamadı; yeniden katılınıyor.');
          return;
        }

        const existingPeers = [];
        for (const [sid, p] of room.peers) {
          if (sid === socket.id) continue;
          existingPeers.push({
            socketId:    sid,
            userId:      p.userId,
            displayName: p.displayName,
            avatarColor: p.avatarColor,
            muted:       p.muted,
            deafened:    p.deafened,
            producers: [...p.producers.entries()].map(([kind, prod]) => ({ kind, producerId: prod.id })),
          });
        }
        const iceConfig = getRtcIceConfig(String(user._id));
        const nextToken = randomBytes(24).toString('base64url');
        peerResumeTokens.set(stale, nextToken);
        socket.emit('sfu:joined', {
          requestId: boundedRequestId(requestId),
          channelId,
          resumed:   true,
          resumeToken: nextToken,
          existingPeers,
          iceServers:         iceConfig.iceServers,
          iceTransportPolicy: iceConfig.iceTransportPolicy,
          ...(iceConfig.warning ? { warning: iceConfig.warning } : {}),
        });
        joinAcknowledged = true;
        // Other participants re-map the peer identity; media keyed by
        // producerId never stops. peer-left/peer-joined would tear down the
        // remote streams for no reason.
        socket.to(`voice:${channelId}`).emit('sfu:peer-reattached', {
          socketId:           socket.id,
          previousSocketId:   previousId,
          userId:             user._id,
          displayName:        user.displayName,
          avatarColor:        user.avatarColor,
        });
        const peerList = getRoomPeerList(channelId);
        const updateRooms = actualServerId
          ? [`voice:${channelId}`, `channel:${channelId}`]
          : [`voice:${channelId}`];
        io.to(updateRooms).emit('voice:room-update', { channelId, peers: peerList });
        return;
      }

      // A client re-establishing a lost session (new socket after a network
      // change) names the session it replaces. Until the server notices the
      // old socket is dead (ping timeout, up to ~45 s) that peer would stay in
      // the room as a ghost the other participants still render (P2 media
      // lab). Only the SAME user's peer in the SAME room is ever removed.
      if (isBoundedId(replaces) && replaces !== socket.id) {
        const stale = sfuPeers.get(replaces);
        if (stale && stale.userId === user._id && stale.channelId === channelId) {
          await cleanupPeer(replaces, io, stale.channelId, stale.serverId ?? undefined);
          if (!isCurrentJoin(generation)) return;
        }
      }

      // A closed tab or reload disconnects as 'transport close', so the old
      // peer waits out its grace window, and a fresh page cannot name it in
      // `replaces`. A fresh join by the same user in the same room supersedes
      // such a disconnected peer; otherwise the others hear and see them twice.
      // Only peers whose socket is gone (grace pending) are affected: a live
      // second device of the same user stays.
      if (resume !== true) {
        for (const [peerSocketId, other] of [...(sfuRooms.get(channelId)?.peers ?? new Map<string, SfuPeer>())]) {
          if (peerSocketId === socket.id || other.userId !== user._id || !disconnectGraceTimers.has(peerSocketId)) continue;
          cancelDisconnectGrace(peerSocketId);
          await cleanupPeer(peerSocketId, io, other.channelId, other.serverId ?? undefined);
          if (!isCurrentJoin(generation)) return;
        }
      }

      const previousPeer = sfuPeers.get(socket.id);
      if (previousPeer) {
        // cleanupPeer owns mediasoup state, but Socket.IO room membership is
        // owned by the socket. Leave the previous canonical voice room before
        // publishing the new peer so a room switch cannot retain ghost access
        // to broadcasts from the old channel.
        const cleanup = (async (): Promise<void> => {
          try {
            await leaveAdapterRoomOrDisconnect(previousPeer.channelId);
          } finally {
            // Even if this join loses the generation race, the old peer is
            // still ours to clean up. A later join waits for this adapter
            // leave before publishing its own room membership.
            if (sfuPeers.get(socket.id) === previousPeer) {
              await cleanupPeer(socket.id, io, previousPeer.channelId, previousPeer.serverId ?? undefined);
              if (!sfuPeers.has(socket.id)) {
                socket.currentVoiceChannel = null;
                socket.currentVoiceServer = null;
              }
            }
          }
        })();
        sfuJoinCleanupInFlight = cleanup;
        try { await cleanup; } finally {
          if (sfuJoinCleanupInFlight === cleanup) sfuJoinCleanupInFlight = null;
        }
        // The SFU path replaces the voice room without calling `voice:leave`
        // (P2P `leaveVoice`). A room switch is still a departure from the old
        // room, so its activity participation must end here as well. A same-room
        // peer replacement is not a departure and must not drop the activity.
        if (previousPeer.channelId !== channelId) {
          await detachActivitiesForVoiceChannel(socket, previousPeer.channelId, 'sfu.room-switch');
        }
        if (!isCurrentJoin(generation)) return;
      }

      const peer: SfuPeer = {
        channelId,
        serverId:        actualServerId,
        userId:          user._id,
        displayName:     user.displayName,
        avatarColor:     user.avatarColor,
        rtpCapabilities,
        sendTransport:   null,
        recvTransport:   null,
        producers:       new Map(),
        consumers:       new Map(),
        muted:           false,
        deafened:        false,
        screensharing:   false,
        video:           false,
      };

      sfuPeers.set(socket.id, peer);
      room.peers.set(socket.id, peer);
      peerSignalingSockets.set(peer, socket);
      provisionalPeer = peer;

      // Do not publish a peer before the adapter has confirmed room membership.
      // A leave/disconnect/new join can invalidate the generation while this
      // promise is pending. Roll back any late membership before a successor
      // is allowed to join, and never retain a provisional peer on failure.
      const adapterJoin = (async (): Promise<void> => {
        let joined = false;
        try {
          await socket.join(`voice:${channelId}`);
          joined = true;
        } finally {
          if (!joined || !isCurrentJoin(generation)) {
            try { await leaveAdapterRoomOrDisconnect(channelId); } finally {
              if (sfuPeers.get(socket.id) === peer) {
                await cleanupPeer(socket.id, io, channelId, actualServerId ?? undefined);
                if (!sfuPeers.has(socket.id)) {
                  socket.currentVoiceChannel = null;
                  socket.currentVoiceServer = null;
                }
              }
            }
          }
        }
      })();
      sfuAdapterJoinInFlight = adapterJoin;
      try { await adapterJoin; } finally {
        if (sfuAdapterJoinInFlight === adapterJoin) sfuAdapterJoinInFlight = null;
      }
      if (!isCurrentJoin(generation)) return;
      socket.currentVoiceChannel = channelId;
      socket.currentVoiceServer  = actualServerId;

      // Authorize again now that the peer is visible to the revocation paths
      // (the same step as `voice:join` in voice.ts): a revocation that ran
      // while this join was in flight found no peer and no room to evict.
      const recheck = await authorizeMediaRoom(channelId, serverId);
      const stillAllowed = !!recheck && (recheck.channelType !== 'stage' || await isStageParticipant(channelId, user._id));
      if (!isCurrentJoin(generation)) return;   // a leave or a newer join owns the cleanup
      if (!stillAllowed || sfuPeers.get(socket.id) !== peer) {
        // Even a rejected join can have a pending asynchronous adapter leave.
        // Publish a barrier so a newer join cannot install its membership
        // until this leave completes; clean up only the original peer object.
        const rejectedJoinCleanup = (async (): Promise<void> => {
          try { await leaveAdapterRoomOrDisconnect(channelId); } finally {
            if (sfuPeers.get(socket.id) === peer) {
              await cleanupPeer(socket.id, io, channelId, actualServerId ?? undefined);
              if (!sfuPeers.has(socket.id)) {
                socket.currentVoiceChannel = null;
                socket.currentVoiceServer = null;
              }
            }
          }
        })();
        sfuJoinCleanupInFlight = rejectedJoinCleanup;
        try { await rejectedJoinCleanup; } finally {
          if (sfuJoinCleanupInFlight === rejectedJoinCleanup) sfuJoinCleanupInFlight = null;
        }
        if (isCurrentJoin(generation)) {
          emitSfuError(socket, 'join', requestId, 'FORBIDDEN', 'Bu medya odasına katılma yetkiniz yok.');
        }
        return;
      }

      // Live media ends at the channel's expiry instant (mediaExpiryEviction.ts).
      await armMediaExpiryEviction(io, channelId, actualServerId);
      if (!isCurrentJoin(generation)) return;   // a leave or a newer join owns the cleanup

      const existingPeers = [];
      for (const [sid, p] of room.peers) {
        if (sid === socket.id) continue;
        existingPeers.push({
          socketId:    sid,
          userId:      p.userId,
          displayName: p.displayName,
          avatarColor: p.avatarColor,
          muted:       p.muted,
          deafened:    p.deafened,
          producers: [...p.producers.entries()].map(([kind, prod]) => ({ kind, producerId: prod.id })),
        });
      }

      const iceConfig = getRtcIceConfig(String(user._id));
      const nextToken = randomBytes(24).toString('base64url');
      peerResumeTokens.set(peer, nextToken);
      socket.emit('sfu:joined', {
        requestId: boundedRequestId(requestId),
        channelId,
        resumeToken: nextToken,
        existingPeers,
        // Told to the others as well when this one cannot receive what they could so far.
        videoCodecs:        announceVideoCodecs(io, room),
        iceServers:         iceConfig.iceServers,
        iceTransportPolicy: iceConfig.iceTransportPolicy,
        ...(iceConfig.warning ? { warning: iceConfig.warning } : {}),
      });
      // A later broadcast failure must not contradict an already delivered
      // success with JOIN_FAILED or tear down a committed media session.
      joinAcknowledged = true;
      socket.to(`voice:${channelId}`).emit('sfu:peer-joined', {
        socketId:    socket.id,
        userId:      user._id,
        displayName: user.displayName,
        avatarColor: user.avatarColor,
      });

      const peerList = getRoomPeerList(channelId);
      const updateRooms = actualServerId
        ? [`voice:${channelId}`, `channel:${channelId}`]
        : [`voice:${channelId}`];
      io.to(updateRooms).emit('voice:room-update', { channelId, peers: peerList });

    } catch (e: unknown) {
      logSfuFailure('join', e);
      // `sfu:joined` is already authoritative; a later notification failure
      // cannot turn it into a failed join retroactively.
      if (joinAcknowledged) return;
      if (provisionalPeer && sfuPeers.get(socket.id) === provisionalPeer) {
        const failedPeer = provisionalPeer;
        const rollback = (async (): Promise<void> => {
          // A successor waits on this barrier. If the peer has already been
          // replaced (e.g. another cleanup), do not leave its adapter room.
          if (sfuPeers.get(socket.id) !== failedPeer) return;
          try {
            await leaveAdapterRoomOrDisconnect(failedPeer.channelId);
          } finally {
            if (sfuPeers.get(socket.id) === failedPeer) {
              try {
                await cleanupPeer(socket.id, io, failedPeer.channelId, failedPeer.serverId ?? undefined);
              } finally {
                if (!sfuPeers.has(socket.id)) {
                  socket.currentVoiceChannel = null;
                  socket.currentVoiceServer = null;
                }
              }
            }
          }
        })();
        sfuJoinCleanupInFlight = rollback;
        try {
          await rollback;
        } catch (cleanupErr) {
          logger.error({ detail: cleanupErr, event: 'sfu.join.rollback_failed' },
            '[SFU] Failed provisional join cleanup.');
        } finally {
          if (sfuJoinCleanupInFlight === rollback) sfuJoinCleanupInFlight = null;
        }
      }
      if (isCurrentJoin(generation)) {
        emitSfuError(socket, 'join', requestId, 'JOIN_FAILED', 'Ses kanalına katılım tamamlanamadı.');
      }
    }
  }

  socket.on('sfu:join', isolateSocketHandler(socket, 'sfu:join', (p: { channelId: string; serverId: string | null; rtpCapabilities: RtpCapabilities; requestId?: string; replaces?: unknown }) => {
    return sfuJoinHandler(p);
  }));
  socket.on('sfu:group-join', isolateSocketHandler(socket, 'sfu:group-join', (p: { channelId: string; serverId?: string; rtpCapabilities: RtpCapabilities; requestId?: string; replaces?: unknown }) => {
    socket.emit('_sfu:join-routed');
    return sfuJoinHandler({ ...p, serverId: p.serverId ?? null });
  }));

  // ── sfu:create-transport ─────────────────────────────────────────────────
  socket.on('sfu:create-transport', isolateSocketHandler(socket, 'sfu:create-transport', async (payload: {
    channelId: string; direction: 'send' | 'recv'; requestId?: string;
  }) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      const { channelId, direction, requestId } = payload;
      if (typeof channelId !== 'string' || channelId.length < 1 || channelId.length > 64 ||
          (direction !== 'send' && direction !== 'recv')) {
        return emitSfuError(socket, 'create-transport', requestId, 'INVALID_TRANSPORT', 'Medya bağlantısı oluşturulamadı.');
      }
      const peer = requireOwnPeerChannel(channelId);
      if (!peer) return emitSfuError(socket, 'create-transport', requestId, 'SESSION_MISMATCH', 'Ses oturumu artık geçerli değil.');
      if (!await authorizeMediaRoom(peer.channelId, peer.serverId)) {
        return emitSfuError(socket, 'create-transport', requestId, 'FORBIDDEN', 'Ses kanalı erişimi artık geçerli değil.');
      }
      const room = sfuRooms.get(peer.channelId);
      if (!room || !isCurrentMediaSession(peer, room)) {
        return emitSfuError(socket, 'create-transport', requestId, 'ROOM_GONE', 'Ses odası artık kullanılamıyor.');
      }
      if (direction === 'send' ? peer.sendTransport : peer.recvTransport) {
        return emitSfuError(socket, 'create-transport', requestId, 'ALREADY_EXISTS', 'Medya bağlantısı zaten hazır.');
      }

      const transport = await createWebRtcTransport(room.router);
      try {
        // Re-check after async native allocation. Peer cleanup cannot close a
        // not-yet-attached transport, so this result must own its own cleanup.
        const stillAllowed = isCurrentMediaSession(peer, room) &&
          !!await authorizeMediaRoom(peer.channelId, peer.serverId);
        if (!stillAllowed || !isCurrentMediaSession(peer, room)) {
          transport.close();
          return emitSfuError(socket, 'create-transport', requestId, 'SESSION_MISMATCH', 'Ses oturumu artık geçerli değil.');
        }
        if (direction === 'send' ? peer.sendTransport : peer.recvTransport) {
          transport.close();
          return emitSfuError(socket, 'create-transport', requestId, 'ALREADY_EXISTS', 'Medya bağlantısı zaten hazır.');
        }
      } catch (err) {
        transport.close();
        throw err;
      }
      if (direction === 'send') peer.sendTransport = transport;
      else {
        peer.recvTransport = transport;
        watchEstimate(transport, peer.consumers);
      }

      transport.on('dtlsstatechange', (state) => {
        if (state === 'closed' || state === 'failed') {
          transport.close();
          if (direction === 'send' && peer.sendTransport === transport) peer.sendTransport = null;
          if (direction === 'recv' && peer.recvTransport === transport) peer.recvTransport = null;
        }
      });

      socket.emit('sfu:transport-created', {
        requestId: boundedRequestId(requestId),
        direction,
        id:             transport.id,
        iceParameters:  transport.iceParameters,
        iceCandidates:  transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
      });
    } catch (e: unknown) {
      logSfuFailure('create-transport', e);
      emitSfuError(socket, 'create-transport', payload?.requestId, 'TRANSPORT_FAILED', 'Medya bağlantısı oluşturulamadı.');
    }
  }));

  // ── sfu:connect-transport ────────────────────────────────────────────────
  socket.on('sfu:connect-transport', isolateSocketHandler(socket, 'sfu:connect-transport', async (payload: {
    channelId: string; direction: 'send' | 'recv'; dtlsParameters: DtlsParameters; requestId?: string;
  }) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      const { channelId, direction, dtlsParameters, requestId } = payload;
      if (typeof channelId !== 'string' || channelId.length < 1 || channelId.length > 64 ||
          (direction !== 'send' && direction !== 'recv') || !dtlsParameters || typeof dtlsParameters !== 'object') return;
      const peer = requireOwnPeerChannel(channelId);
      if (!peer) return;
      if (!await authorizeMediaRoom(peer.channelId, peer.serverId) || sfuPeers.get(socket.id) !== peer) {
        return emitSfuError(socket, 'connect-transport', requestId, 'FORBIDDEN', 'Ses kanalı erişimi artık geçerli değil.');
      }
      const room = sfuRooms.get(peer.channelId);
      const transport = direction === 'send' ? peer.sendTransport : peer.recvTransport;
      if (!room || !isCurrentMediaSession(peer, room) || !transport) return;
      await transport.connect({ dtlsParameters });
      // Connecting DTLS is async. The socket may have disconnected, the peer
      // may have switched room, or this transport may have been replaced while
      // native connect() was in flight. Never acknowledge stale DTLS state.
      if (!isCurrentMediaSession(peer, room) || transport.closed ||
          (direction === 'send' ? peer.sendTransport : peer.recvTransport) !== transport) {
        return emitSfuError(socket, 'connect-transport', requestId, 'SESSION_MISMATCH', 'Ses oturumu artık geçerli değil.');
      }
      socket.emit('sfu:transport-connected', { requestId: boundedRequestId(requestId), direction });
    } catch (e: unknown) {
      logSfuFailure('connect-transport', e);
      emitSfuError(socket, 'connect-transport', payload?.requestId, 'CONNECT_FAILED', 'Medya bağlantısı kurulamadı.');
    }
  }));

  // ── sfu:produce ──────────────────────────────────────────────────────────
  socket.on('sfu:produce', isolateSocketHandler(socket, 'sfu:produce', async (payload: {
    channelId:     string;
    kind:          'audio' | 'video';
    rtpParameters: RtpParameters;
    appData?:      Record<string, unknown>;
    requestId?:    string;
  }) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      const { channelId, kind, rtpParameters, appData, requestId } = payload;
      if (!isBoundedId(channelId) || (kind !== 'audio' && kind !== 'video') ||
          !isBoundedRtpObject(rtpParameters, true) ||
          (appData !== undefined && (!appData || typeof appData !== 'object' || Array.isArray(appData) || Object.keys(appData).length > 32))) {
        return emitSfuError(socket, 'produce', requestId, 'INVALID_PRODUCER', 'Medya yayını başlatılamadı.');
      }
      const peer = requireOwnPeerChannel(channelId);
      if (!peer || !peer.sendTransport) return;
      const publishAuthority = await authorizeMediaRoom(peer.channelId, peer.serverId, true);
      if (!publishAuthority || (publishAuthority.channelType === 'stage' && !await isStageSpeaker(peer.channelId, user._id))) {
        return emitSfuError(socket, 'produce', requestId, 'FORBIDDEN', 'Bu medya odasında yayın yapma yetkiniz yok.');
      }
      const canonicalChannelId = peer.channelId;

      const isScreen = appData?.screen === true;
      const isScreenAudio = appData?.screenAudio === true;
      // Screen video and system audio are distinct producer identities even
      // though mediasoup transports the latter as an ordinary audio track.
      // Keeping separate keys prevents a screen-audio producer from replacing
      // the microphone producer or colliding with the screen video producer.
      if ((isScreen && kind !== 'video') || (isScreenAudio && kind !== 'audio') || (isScreen && isScreenAudio)) {
        return emitSfuError(socket, 'produce', requestId, 'INVALID_PRODUCER', 'Medya yayını başlatılamadı.');
      }
      const trackKind = isScreenAudio ? 'screen-audio' : (isScreen ? 'screen' : kind);
      // A moderator's mute holds for the call: the microphone cannot be published again until it is lifted.
      if (trackKind === 'audio' && peer.serverId && await isServerMuted(peer.channelId, user._id)) {
        return emitSfuError(socket, 'produce', requestId, 'SERVER_MUTED', 'Bir moderatör sizi bu görüşmede susturdu.');
      }
      if (peer.producers.has(trackKind)) {
        return emitSfuError(socket, 'produce', requestId, 'ALREADY_EXISTS', 'Bu medya yayını zaten açık.');
      }

      // Sprint 120 A3 defaults; P8-03: a single encoding keeps a valid client-requested SVC mode.
      const normalizedRtp = normalizeProducerRtpParameters(rtpParameters, kind, isScreen);

      const room = sfuRooms.get(canonicalChannelId);
      const sendTransport = peer.sendTransport;
      if (!room || !sendTransport || !isCurrentMediaSession(peer, room)) {
        return emitSfuError(socket, 'produce', requestId, 'SESSION_MISMATCH', 'Ses oturumu artık geçerli değil.');
      }
      const producer = await sendTransport.produce({ kind, rtpParameters: normalizedRtp, appData: appData ?? {} });
      let mayPublish = false;
      try {
        // A moderation/stage-role revocation can arrive while mediasoup
        // allocates a producer. Permission at the start is not enough.
        if (isCurrentMediaSession(peer, room) && peer.sendTransport === sendTransport) {
          const currentAuthority = await authorizeMediaRoom(peer.channelId, peer.serverId, true);
          mayPublish = !!currentAuthority &&
            (currentAuthority.channelType !== 'stage' || await isStageSpeaker(peer.channelId, user._id));
        }
      } catch (err) {
        producer.close();
        throw err;
      }
      if (!mayPublish || !isCurrentMediaSession(peer, room) || peer.sendTransport !== sendTransport) {
        producer.close();
        return emitSfuError(socket, 'produce', requestId, 'SESSION_MISMATCH', 'Ses oturumu artık geçerli değil.');
      }
      if (peer.producers.has(trackKind)) {
        producer.close();
        return emitSfuError(socket, 'produce', requestId, 'ALREADY_EXISTS', 'Bu medya yayını zaten açık.');
      }
      peer.producers.set(trackKind, producer);

      producer.on('score', (scores) => (peerSignalingSockets.get(peer) ?? socket).emit('sfu:producer-score', { producerId: producer.id, kind: trackKind, scores }));
      producer.on('videoorientationchange', (o) => (peerSignalingSockets.get(peer) ?? socket).to(`voice:${canonicalChannelId}`).emit('sfu:video-orientation', { producerId: producer.id, orientation: o }));
      producer.on('transportclose', () => {
        if (peer.producers.get(trackKind) === producer) peer.producers.delete(trackKind);
      });

      socket.emit('sfu:produced', { requestId: boundedRequestId(requestId), producerId: producer.id, kind: trackKind });
      socket.to(`voice:${canonicalChannelId}`).emit('sfu:new-producer', {
        socketId: socket.id, userId: user._id, producerId: producer.id, kind: trackKind,
        hasSimulcast: kind === 'video' && (normalizedRtp.encodings?.length ?? 0) > 1,
      });
    } catch (e: unknown) {
      logSfuFailure('produce', e);
      emitSfuError(socket, 'produce', payload?.requestId, 'PRODUCE_FAILED', 'Medya yayını başlatılamadı.');
    }
  }));

  // ── sfu:set-preferred-layer ──────────────────────────────────────────────
  socket.on('sfu:set-preferred-layer', isolateSocketHandler(socket, 'sfu:set-preferred-layer', async ({
    producerId, spatialLayer, temporalLayer,
  }: { producerId: string; spatialLayer: number; temporalLayer: number }) => {
    try {
      const peer = sfuPeers.get(socket.id);
      if (!peer) return;
      if (!await authorizeMediaRoom(peer.channelId, peer.serverId) || sfuPeers.get(socket.id) !== peer) return;
      const consumer = peer.consumers.get(producerId);
      if (!consumer || consumer.type !== 'simulcast') return;
      await consumer.setPreferredLayers({ spatialLayer, temporalLayer });
    } catch (e: unknown) {
      logger.warn('[SFU] set-preferred-layer error:', (e as Error).message);
    }
  }));

  // ── sfu:consume ──────────────────────────────────────────────────────────
  socket.on('sfu:consume', isolateSocketHandler(socket, 'sfu:consume', async (payload: {
    channelId: string; producerId: string; rtpCapabilities: RtpCapabilities; requestId?: string; recover?: unknown;
  }) => {
    try {
      if (!payload || typeof payload !== 'object') return;
      const { channelId, producerId, rtpCapabilities, requestId } = payload;
      if (!isBoundedId(channelId) || !isBoundedId(producerId) || !isBoundedRtpObject(rtpCapabilities)) {
        return emitSfuError(socket, 'consume', requestId, 'INVALID_CONSUMER', 'Medya akışı alınamadı.');
      }
      const peer = requireOwnPeerChannel(channelId);
      if (!peer || !peer.recvTransport) return;
      if (peer.consumers.has(producerId) && payload.recover !== true) {
        return emitSfuError(socket, 'consume', requestId, 'ALREADY_EXISTS', 'Medya akışı zaten bağlı.');
      }
      if (!await authorizeMediaRoom(peer.channelId, peer.serverId)) {
        return emitSfuError(socket, 'consume', requestId, 'FORBIDDEN', 'Ses kanalı erişimi artık geçerli değil.');
      }
      const room = sfuRooms.get(peer.channelId);
      const recvTransport = peer.recvTransport;
      if (!room || !recvTransport || !isCurrentMediaSession(peer, room)) return;
      const producerBelongsToRoom = [...room.peers.values()].some(p =>
        [...p.producers.values()].some(prod => prod.id === producerId)
      );
      const sourceProducer = producerBelongsToRoom
        ? [...room.peers.values()].flatMap(p => [...p.producers.values()]).find(prod => prod.id === producerId)
        : undefined;
      // P8-03: tell the receiver how many simulcast layers it may choose from, so a preference is never
      // requested for a layer that does not exist.
      const spatialLayers = Math.max(1, sourceProducer?.rtpParameters?.encodings?.length ?? 1);
      if (!producerBelongsToRoom) {
        return emitSfuError(socket, 'consume', requestId, 'NOT_FOUND', 'Medya akışı artık kullanılamıyor.');
      }
      // A disconnect may have lost the response to an already committed
      // consume. An authenticated owner can fetch its own consumer again.
      const existing = peer.consumers.get(producerId);
      if (existing && payload.recover === true) {
        return socket.emit('sfu:consumed', {
          requestId: boundedRequestId(requestId), consumerId: existing.id,
          producerId, kind: existing.kind, rtpParameters: existing.rtpParameters,
          simulcast: existing.type === 'simulcast', spatialLayers,
        });
      }

      if (!room.router.canConsume({ producerId, rtpCapabilities })) {
        return emitSfuError(socket, 'consume', requestId, 'INCOMPATIBLE', 'Bu medya akışı cihazınızda açılamıyor.');
      }

      const consumer = await recvTransport.consume({ producerId, rtpCapabilities, paused: true });
      let mayConsume = false;
      try {
        // Membership may be revoked during native consume(); do not publish
        // a newly allocated consumer using the old authorization decision.
        if (isCurrentMediaSession(peer, room) && peer.recvTransport === recvTransport) {
          mayConsume = !!await authorizeMediaRoom(peer.channelId, peer.serverId);
        }
      } catch (err) {
        consumer.close();
        throw err;
      }
      if (!mayConsume || !isCurrentMediaSession(peer, room) || peer.recvTransport !== recvTransport ||
          ![...room.peers.values()].some(p => [...p.producers.values()].some(prod => prod.id === producerId))) {
        consumer.close();
        return emitSfuError(socket, 'consume', requestId, 'SESSION_MISMATCH', 'Ses oturumu artık geçerli değil.');
      }
      if (peer.consumers.has(producerId)) {
        consumer.close();
        return emitSfuError(socket, 'consume', requestId, 'ALREADY_EXISTS', 'Medya akışı zaten bağlı.');
      }
      peer.consumers.set(producerId, consumer);

      consumer.on('transportclose', () => {
        if (peer.consumers.get(producerId) === consumer) peer.consumers.delete(producerId);
      });
      consumer.on('producerclose', () => {
        if (peer.consumers.get(producerId) !== consumer) return;
        peer.consumers.delete(producerId);
        (peerSignalingSockets.get(peer) ?? socket).emit('sfu:producer-closed', { producerId });
      });

      socket.emit('sfu:consumed', {
        requestId: boundedRequestId(requestId),
        consumerId:    consumer.id,
        producerId,
        kind:          consumer.kind,
        rtpParameters: consumer.rtpParameters,
        simulcast:     consumer.type === 'simulcast',
        spatialLayers,
      });
    } catch (e: unknown) {
      logSfuFailure('consume', e);
      emitSfuError(socket, 'consume', payload?.requestId, 'CONSUME_FAILED', 'Medya akışı alınamadı.');
    }
  }));

  // ── sfu:resume-consumer ──────────────────────────────────────────────────
  socket.on('sfu:resume-consumer', isolateSocketHandler(socket, 'sfu:resume-consumer', async ({ producerId, requestId }: { producerId: string; requestId?: string }) => {
    try {
      const peer = sfuPeers.get(socket.id);
      if (!peer) return;
      if (!isBoundedId(producerId)) return;
      if (!await authorizeMediaRoom(peer.channelId, peer.serverId) || sfuPeers.get(socket.id) !== peer) {
        return emitSfuError(socket, 'resume-consumer', requestId, 'FORBIDDEN', 'Ses kanalı erişimi artık geçerli değil.');
      }
      const consumer = peer.consumers.get(producerId);
      if (consumer) await consumer.resume();
    } catch (e: unknown) {
      logger.error({ detail: e }, '[SFU] resume-consumer error:');
    }
  }));

  // ── sfu:pause-consumer ───────────────────────────────────────────────────
  // A receiver that shows a picture nowhere says so, and none of it is sent until it resumes (which also asks the
  // sender for a whole picture). Sound is never paused: it has to be heard whatever is on the screen.
  // Only less is sent than before, so this needs no new authorization; resuming does and gets it above.
  socket.on('sfu:pause-consumer', isolateSocketHandler(socket, 'sfu:pause-consumer', async (payload: { producerId?: unknown }) => {
    const producerId = payload?.producerId;
    if (!isBoundedId(producerId)) return;
    const consumer = sfuPeers.get(socket.id)?.consumers.get(producerId);
    if (!consumer || consumer.kind !== 'video') return;
    try {
      await consumer.pause();
    } catch (e: unknown) {
      logger.error({ detail: e }, '[SFU] pause-consumer error:');
    }
  }));

  // ── sfu:close-producer ───────────────────────────────────────────────────
  socket.on('sfu:close-producer', isolateSocketHandler(socket, 'sfu:close-producer', ({ kind }: { kind: string }) => {
    const peer = sfuPeers.get(socket.id);
    if (!peer) return;
    const producer = peer.producers.get(kind);
    if (producer) { producer.close(); peer.producers.delete(kind); }
  }));

  // ── sfu:leave ────────────────────────────────────────────────────────────
  socket.on('sfu:leave', isolateSocketHandler(socket, 'sfu:leave', async (payload: { channelId?: string; serverId?: string }) => {
    ++sfuJoinGeneration;
    if (sfuLeaveInFlight) return sfuLeaveInFlight;
    const peer = sfuPeers.get(socket.id);
    if (!peer) {
      // A join may have failed before a peer was published (or the client may
      // only call the SFU leave path). The explicit leave is still a departure,
      // so the activity participation must end. The hook is scoped to channels
      // this socket actually joined, so a foreign id is a no-op regardless.
      await detachActivitiesForVoiceChannel(
        socket,
        typeof payload?.channelId === 'string' ? payload.channelId : '',
        'sfu.leave.no_peer',
      );
      return;
    }
    const pendingAdapterJoin = sfuAdapterJoinInFlight;
    const previousJoinCleanup = sfuJoinCleanupInFlight;
    const leave = (async (): Promise<void> => {
      if (pendingAdapterJoin) {
        try { await pendingAdapterJoin; } catch { /* join failed: still leave */ }
      }
      if (previousJoinCleanup) await previousJoinCleanup;
      try {
        await leaveAdapterRoomOrDisconnect(peer.channelId);
      } finally {
        // A leave can finish after a replacement session has been installed.
        // Never clean up or clear a different peer by socket ID alone.
        if (sfuPeers.get(socket.id) === peer) {
          await cleanupPeer(socket.id, io, peer.channelId, peer.serverId ?? undefined);
          if (!sfuPeers.has(socket.id)) {
            socket.currentVoiceChannel = null;
            socket.currentVoiceServer = null;
          }
        }
      }
    })();
    sfuLeaveInFlight = leave;
    try { await leave; } finally {
      if (sfuLeaveInFlight === leave) sfuLeaveInFlight = null;
    }
    // SFU media teardown removes the `voice:<id>` membership without going
    // through `leaveVoice`. Without this, the participant stayed in the
    // activity session (ghost participant) and a host departure left the
    // activity orphaned in the channel.
    await detachActivitiesForVoiceChannel(socket, peer.channelId, 'sfu.leave');
  }));

  // ── voice:state-update ───────────────────────────────────────────────────
  socket.on('voice:state-update', isolateSocketHandler(socket, 'voice:state-update', async ({
    channelId, muted, deafened, screensharing, video,
  }: { channelId: string; muted: boolean; deafened: boolean; screensharing: boolean; video: boolean }) => {
    if ([muted, deafened, screensharing, video].some(value => typeof value !== 'boolean')) return;
    const peer = requireOwnPeerChannel(channelId);
    if (!peer) return;
    const allowed = await authorizeMediaRoom(peer.channelId, peer.serverId);
    if (!allowed || sfuPeers.get(socket.id) !== peer) return;
    Object.assign(peer, { muted, deafened, screensharing, video });
    socket.to(`voice:${peer.channelId}`).emit('voice:peer-state', {
      socketId: socket.id, userId: user._id, muted, deafened, screensharing, video,
    });
  }));

  // ── voice:activity ───────────────────────────────────────────────────────
  socket.on('voice:activity', isolateSocketHandler(socket, 'voice:activity', async ({ channelId, speaking }: { channelId: string; speaking: boolean }) => {
    if (typeof speaking !== 'boolean') return;
    const peer = requireOwnPeerChannel(channelId);
    if (!peer) return;
    const allowed = await authorizeMediaRoom(peer.channelId, peer.serverId);
    if (!allowed || sfuPeers.get(socket.id) !== peer) return;
    socket.to(`voice:${peer.channelId}`).emit('voice:activity', { socketId: socket.id, userId: user._id, speaking });
  }));

  // ── disconnect ───────────────────────────────────────────────────────────
  socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async (reason?: unknown) => {
    // Invalidating a pending join is essential even when no peer has been
    // published yet: otherwise its eventual authorization can resurrect a
    // ghost peer after Socket.IO has finished disconnecting this socket.
    sfuDisconnected = true;
    ++sfuJoinGeneration;
    // A pending adapter join must finish its rollback before disconnect
    // cleanup reports completion; otherwise a late join can resurrect a room.
    if (sfuAdapterJoinInFlight) {
      try { await sfuAdapterJoinInFlight; } catch { /* failed join already rolled back */ }
    }
    const peer = sfuPeers.get(socket.id);
    if (!peer) return;
    // MEDIA-11: a transient transport-level loss (Socket.IO heartbeat
    // starvation under bandwidth squeeze, Wi-Fi roam, brief mobile outage)
    // leaves the ICE/DTLS/SRTP media path healthy. The peer survives a grace
    // window so the client can RESUME the session instead of rebuilding it.
    // Every deliberate termination (explicit leave, revocation/eviction,
    // forced close, client-initiated disconnect) still cleans up at once:
    // those reasons are not in TRANSIENT_DISCONNECT_REASONS, and the eviction
    // paths call cleanupPeer directly without going through here.
    if (typeof reason === 'string' && TRANSIENT_DISCONNECT_REASONS.has(reason)) {
      scheduleDisconnectGrace(socket.id, io, peer);
      return;
    }
    await cleanupPeer(socket.id, io, peer.channelId, peer.serverId ?? undefined);
  }));
}
