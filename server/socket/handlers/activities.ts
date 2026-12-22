// server/socket/handlers/activities.ts
// Sprint 82: Activities socket handler
// Sesli kanaldaki iframe tabanlı mini uygulama oturumlarını yönetir.

import type { HandlerSocket, HandlerServer } from '../handler-contracts';
import { v4 as uuidv4 } from 'uuid';
import logger from '../../lib/logger';
import { validateSocketPayload, socketSchemas } from '../../middleware/validate';
import { resolvePermissions, hasPermission, PERMS } from '../../lib/permissions';
import { Channels } from '../../db/repositories';
import { isolateSocketHandler } from '../handlerIsolation';
import { activityStore, type ActivitySession } from './activity-store';
import { detachWatchSocket, endWatchSession } from './activities/watch-together';
import { detachDrawSocket, endDrawSession } from './activities/draw-together';
import { endChessSession } from './activities/chess-arbiter';


// ── State is owned by activity-store (Redis in clustered production). ─────────

// ── Allowed activity IDs (allowlist) ─────────────────────────────────────────

const ALLOWED_ACTIVITY_IDS = new Set([
  'watch-together',
  'chess',
  'draw-together',
  'word-snack',
  'trivia',
]);

// ── Helpers ───────────────────────────────────────────────────────────────────

async function _authorizeActivityChannel(
  socket: HandlerSocket,
  userId: string,
  channelId: string,
  claimedServerId?: string | null,
): Promise<{ serverId: string } | null> {
  if (!userId || !channelId) return null;
  // Activities are a voice-room feature. Socket.IO room membership is
  // server-owned state established only after an authorized P2P/SFU join.
  if (!socket.rooms.has(`voice:${channelId}`)) return null;
  const channel = await Channels.findById(channelId).catch(() => null);
  if (!channel) return null;
  const actualServerId = String(channel.serverId ?? '');
  if (!actualServerId || (claimedServerId && claimedServerId !== actualServerId)) return null;
  const perms = await resolvePermissions(userId, actualServerId, channelId).catch(() => 0);
  if (!hasPermission(perms, PERMS.VIEW_CHANNELS) || !hasPermission(perms, PERMS.CONNECT)) return null;
  return { serverId: actualServerId };
}

function _serializeSession(s: ActivitySession) {
  return {
    activityId:   s.activityId,
    channelId:    s.channelId,
    serverId:     s.serverId,
    hostUserId:   s.hostUserId,
    participants: [...s.participants],
    startedAt:    s.startedAt,
    sessionId:    s.sessionId,
  };
}

function _participantSockets(session: ActivitySession): Map<string, string> {
  return session.participantSockets ?? (session.participantSockets = new Map());
}

/** Yardımcı oturum temizliği fail-safe: activity yaşam döngüsünü ASLA düşürmez. */
async function _cleanupAux(
  operation: () => Promise<unknown>,
  event: string,
  channelId: string,
): Promise<void> {
  try {
    await operation();
  } catch (err) {
    logger.warn({ err, event, channelId }, '[activities] aux-session cleanup failed');
  }
}

/** Hem watch hem draw hem chess oturumunu kapatır (activity:ended / yeni activity). */
async function _endAuxSessions(channelId: string, io: HandlerServer, event: string, afterEnd = false): Promise<void> {
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['watch', () => endWatchSession(channelId, { io })],
    ['draw', () => endDrawSession(channelId, { io })],
    ['chess', () => endChessSession(channelId)],
  ];
  for (const [name, end] of steps) {
    // After an activity ended, another one may already run here (started through any node). Its
    // start has cleaned up the old state, so a late cleanup would only wipe the new one.
    if (afterEnd && await activityStore.get(channelId).catch(() => null)) return;
    await _cleanupAux(end, `${event}.${name}_end_failed`, channelId);
  }
}

/** Yalnız bu soketi hem watch hem draw oturumundan çıkarır. */
async function _detachAuxSessions(
  channelId: string,
  socketId: string,
  io: HandlerServer,
  socket: HandlerSocket,
  event: string,
): Promise<void> {
  await _cleanupAux(
    () => detachWatchSocket(channelId, socketId, { io, socket }),
    `${event}.watch_detach_failed`,
    channelId,
  );
  await _cleanupAux(
    () => detachDrawSocket(channelId, socketId, { io, socket }),
    `${event}.draw_detach_failed`,
    channelId,
  );
}

// ── Yetim oturum tespiti ─────────────────────────────────────────────────────
//
// Aktivite oturumu Redis'te 6 saat TTL ile yaşar. Süreç çökerse, düğüm
// öldürülürse ya da Redis bağlantısı koparsa `disconnect` hiç çalışmaz; geride
// hiçbir canlı soketi olmayan bir oturum kalır ve `activity:start` o kanalı
// saatlerce kilitler ("Bu kanalda zaten bir aktivite aktif."). Kural: oturum
// ancak GERÇEKTEN canlı bir katılımcı soketi varsa aktiftir.
//
// Güvenli taraf: canlılık KANITLANAMIYORSA oturum aktif sayılır. Yanlış
// devralma, süren bir oyunu ortasından keser; yanlış reddetme yalnız bekletir.

/** `voice:<channelId>` içindeki soket kimlikleri; `null` = kanıtlanamadı. */
async function _liveVoiceSocketIds(io: HandlerServer, channelId: string): Promise<Set<string> | null> {
  if (typeof io.in !== 'function') return null;
  try {
    const sockets = await io.in(`voice:${channelId}`).fetchSockets();
    return new Set(sockets.map(s => s.id));
  } catch {
    return null;
  }
}

/** Oturum yetim mi? Yalnız soket sahipliği taşıyan ve TÜM soketleri ses
 * odasından ayrılmış oturumlar devralınabilir. Eski (legacy) biçim ve
 * kanıtlanamayan canlılık her zaman `false` döner. */
async function _isOrphanSession(io: HandlerServer, channelId: string, session: ActivitySession): Promise<boolean> {
  const sockets = session.participantSockets;
  if (!sockets || sockets.size === 0) return false;
  const live = await _liveVoiceSocketIds(io, channelId);
  if (!live) return false;
  for (const socketId of sockets.keys()) {
    if (live.has(socketId)) return false;
  }
  return true;
}

/** Remove only this connection. Returns true when the user has no other
 * joined socket and was therefore removed from the public participant set. */
function _removeParticipantSocket(session: ActivitySession, socketId: string, userId: string): boolean {
  const sockets = _participantSockets(session);
  const hadSocket = sockets.get(socketId) === userId;
  if (hadSocket) sockets.delete(socketId);

  // Legacy persisted sessions did not carry socket ownership. Preserve their
  // old single-socket leave behavior, while all newly written sessions use the
  // exact socket map below.
  const hasOtherSocket = [...sockets.values()].some(id => id === userId);
  if (!hasOtherSocket && (hadSocket || sockets.size === 0)) {
    session.participants.delete(userId);
    return true;
  }
  return false;
}

// ── Handler ───────────────────────────────────────────────────────────────────

export function registerActivityHandlers(
  socket: HandlerSocket,
  io:     HandlerServer,
  userId: string,
): void {

  const joinedActivityChannels = new Set<string>();
  const activitySocketId = typeof socket.id === 'string' && socket.id
    ? socket.id
    : `activity-socket:${uuidv4()}`;

  // ── Ortak ayrılma yolu ──────────────────────────────────────────────────────
  // `activity:leave` ve ses odasından ayrılma aynı kuralları uygulamak
  // ZORUNDADIR; iki kopya zamanla ayrışır. Tek uygulama:
  //   · bu soketi participantSockets'tan düşür,
  //   · host gitti ya da kimse kalmadıysa oturumu bitir (watch/draw/chess dahil),
  //   · aksi hâlde yalnız bu soketin yan oturum katılımını kaldır.
  async function leaveJoinedChannel(channelId: string, source = 'activity.leave'): Promise<void> {
    const outcome = await activityStore.withLock(channelId, async () => {
      const session = await activityStore.get(channelId);
      if (!session || !session.participants.has(userId)) return null;
      _removeParticipantSocket(session, activitySocketId, userId);
      if (session.participants.size === 0 || !session.participants.has(session.hostUserId)) {
        await activityStore.del(channelId);
        return { ended: true as const, sessionId: session.sessionId, participants: [] as string[] };
      }
      await activityStore.set(channelId, session);
      return { ended: false as const, sessionId: session.sessionId, participants: [...session.participants] };
    });
    joinedActivityChannels.delete(channelId);
    if (!outcome) return;
    if (outcome.ended) {
      // Activity bitti: kanalın watch ve draw oturumları da bitmeli (yetim kayıt yok).
      await _endAuxSessions(channelId, io, `${source}.cleanup_failed`, true);
      io.to([`channel:${channelId}`, `voice:${channelId}`]).emit('activity:ended', { channelId, sessionId: outcome.sessionId });
      logger.info({ event: 'activity.ended', channelId, sessionId: outcome.sessionId }, 'Activity ended');
    } else {
      // Yalnız BU soketin watch/draw katılımı kalkar; diğer sekmeler korunur.
      await _detachAuxSessions(channelId, activitySocketId, io, socket, source);
      io.to([`channel:${channelId}`, `voice:${channelId}`]).emit('activity:participants_updated', { channelId, participants: outcome.participants });
    }
  }

  // Ses ayrılmasının sahibi `voice:leave`/`leaveVoice` yoludur; oradan çağrılır.
  // Kapsam bu soketin GERÇEKTEN katıldığı kanallarla sınırlıdır: istemcinin
  // gönderdiği herhangi bir kanal kimliği başka bir oturumu etkileyemez.
  socket.leaveActivitiesForChannel = async (channelId: string) => {
    if (!channelId) return;
    // draw:join / wt:join do not require activity:join, so these rooms are checked on
    // their own. They are left first: access must end even if the store is unavailable.
    const auxRooms = [`draw:${channelId}`, `wt:${channelId}`].filter(room => socket.rooms.has(room));
    for (const room of auxRooms) socket.leave(room);
    if (joinedActivityChannels.has(channelId)) await leaveJoinedChannel(channelId);
    else if (auxRooms.length > 0) await _detachAuxSessions(channelId, activitySocketId, io, socket, 'activity.voice_leave');
  };

  /** A voice departure while a start/join was being stored found nothing to clean up
   *  (the channel was not registered yet). Undo the stored participation here. */
  async function leftVoiceMeanwhile(channelId: string): Promise<boolean> {
    if (socket.rooms.has(`voice:${channelId}`)) return false;
    await leaveJoinedChannel(channelId);
    return true;
  }

  // ── activity:start ──────────────────────────────────────────────────────────
  socket.on('activity:start', isolateSocketHandler(socket, 'activity:start', async (payload: { activityId: string; channelId: string; serverId: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.activityStart).valid) return;
    const { activityId, channelId, serverId } = payload ?? {};
    if (!activityId || !channelId || !serverId) return;
    if (!ALLOWED_ACTIVITY_IDS.has(activityId)) {
      socket.emit('activity:error', { message: 'Bilinmeyen aktivite ID.' });
      return;
    }

    // Authorize before consulting live session state so unauthorized callers
    // cannot use the endpoint as an activity-existence oracle.
    const authority = await _authorizeActivityChannel(socket, userId, channelId, serverId);
    if (!authority) {
      socket.emit('activity:error', { message: 'Bu kanala bağlanma izniniz yok.' });
      return;
    }

    // Asked before the lock: with an unresponsive node the answer takes as long as the lock lease.
    const observed = await activityStore.get(channelId);
    const orphanId = observed && await _isOrphanSession(io, channelId, observed) ? observed.sessionId : null;
    const result = await activityStore.withLock(channelId, async () => {
      const existing = await activityStore.get(channelId);
      if (existing && existing.sessionId !== orphanId) return null;
      const session: ActivitySession = {
        activityId, channelId, serverId: authority.serverId, hostUserId: userId,
        participants: new Set([userId]), participantSockets: new Map([[activitySocketId, userId]]),
        startedAt: Date.now(), sessionId: uuidv4(),
      };
      await activityStore.set(channelId, session);
      return { session, recoveredFrom: existing?.sessionId };
    });
    if (!result) {
      socket.emit('activity:error', { message: 'Bu kanalda zaten bir aktivite aktif.' });
      return;
    }
    const { session: startedSession, recoveredFrom } = result;
    if (recoveredFrom) {
      // Yetim oturum devralındı: sahibi/soketleri yok, ama bayat yan oturumlar
      // (watch/draw/chess) hâlâ kanalda olabilir; aşağıdaki temizlik onları
      // kapatır. Kanıt: tüm participant soketleri `voice:<channelId>` dışında.
      logger.warn(
        { event: 'activity.orphan_recovered', channelId, previousSessionId: recoveredFrom, sessionId: startedSession.sessionId },
        'Orphan activity session recovered',
      );
    }
    joinedActivityChannels.add(channelId);
    if (await leftVoiceMeanwhile(channelId)) return;
    // Yeni activity, önceki oturumdan kalan bayat watch/draw durumunu devralmaz.
    await _endAuxSessions(channelId, io, 'activity.start.cleanup_failed');
    const serialized = _serializeSession(startedSession);
    // A redirected SFU owner socket is in the voice room, while channel updates also reach the app socket.
    io.to([`channel:${channelId}`, `voice:${channelId}`]).emit('activity:started', serialized);
    logger.info({ event: 'activity.started', activityId, channelId, hostUserId: userId, sessionId: startedSession.sessionId }, 'Activity started');
  }));

  // ── activity:join ───────────────────────────────────────────────────────────
  socket.on('activity:join', isolateSocketHandler(socket, 'activity:join', async (payload: { channelId: string; sessionId: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.activityJoin).valid) return;
    const { channelId, sessionId } = payload ?? {};
    if (!channelId || !sessionId) return;

    // X-P9-I (2026-11-25): authorise BEFORE reading the session. Reading first answered "not found" vs "no access"
    // and so told a caller without access whether a session existed in that channel. Both now get the same answer.
    // The server authority comes from the channel itself; the session must belong to that server.
    const access = await _authorizeActivityChannel(socket, userId, channelId);
    const observed = access ? await activityStore.get(channelId) : null;
    if (!access || !observed || observed.sessionId !== sessionId || observed.serverId !== access.serverId) {
      socket.emit('activity:error', { message: 'Aktivite oturumu bulunamadı.' }); return;
    }
    // A stale session id must not resurrect an orphan: `activity:start` takes
    // over such a session, so joining it would re-created the same ghost
    // participant list it is meant to replace. Same liveness rule, fail-closed.
    // Asked before the lock, as in `activity:start`.
    const orphan = await _isOrphanSession(io, channelId, observed);
    const joined = orphan ? null : await activityStore.withLock(channelId, async () => {
      const session = await activityStore.get(channelId);
      if (!session || session.sessionId !== sessionId || session.serverId !== observed.serverId) return null;
      session.participants.add(userId);
      _participantSockets(session).set(activitySocketId, userId);
      await activityStore.set(channelId, session);
      return session;
    });
    if (!joined) { socket.emit('activity:error', { message: 'Aktivite oturumu bulunamadı.' }); return; }
    joinedActivityChannels.add(channelId);
    if (await leftVoiceMeanwhile(channelId)) return;
    io.to([`channel:${channelId}`, `voice:${channelId}`]).emit('activity:participants_updated', { channelId, participants: [...joined.participants] });
    socket.emit('activity:join_ok', _serializeSession(joined));
    logger.info({ event: 'activity.joined', channelId, userId, sessionId }, 'User joined activity');
  }));

  // ── activity:leave ──────────────────────────────────────────────────────────
  socket.on('activity:leave', isolateSocketHandler(socket, 'activity:leave', async (payload: { channelId: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.activityChannelId).valid) return;
    const { channelId } = payload ?? {};
    if (!channelId) return;
    await leaveJoinedChannel(channelId);
  }));

  // ── activity:list ───────────────────────────────────────────────────────────
  socket.on('activity:list', isolateSocketHandler(socket, 'activity:list', async (payload: { channelId: string; requestId?: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.activityList).valid) return;
    const { channelId, requestId } = payload ?? {};
    if (!channelId) return;
    const reply = (session: ReturnType<typeof _serializeSession> | null) =>
      socket.emit('activity:list_result', requestId ? { requestId, session } : session);
    const session = await activityStore.get(channelId);
    if (!session) return reply(null);
    // Advertise only sessions that still have a live participant socket. An
    // orphan is recoverable through `activity:start`, but showing it as active
    // would send clients back into a session whose host and participants are gone.
    if (await _isOrphanSession(io, channelId, session)) return reply(null);
    const authority = await _authorizeActivityChannel(socket, userId, channelId, session.serverId);
    reply(authority ? _serializeSession(session) : null);
  }));

  // Alt aktivite handler'ları (chess / draw-together / watch-together) BURADA
  // kaydedilmez. Tek sahipleri `socket/index.ts` bağlantı kurulumudur; orada
  // kullanıcının gerçek displayName/avatarColor değerleri de geçirilir.
  // Daha önce burada da kaydediliyorlardı: aynı sokete iki `socket.on`
  // dinleyicisi bağlanıyor, join/mutasyonlar iki kez işleniyor ve yayınlar
  // çoğalıyordu (Round 9 Watch Together ile birlikte fark edildi).

  // ── Disconnect temizliği ─────────────────────────────────────────────────────
  socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async () => {
    const channels = [...joinedActivityChannels];
    joinedActivityChannels.clear();
    for (const channelId of channels) {
      await leaveJoinedChannel(channelId, 'activity.disconnect');
    }
  }));
}

// ── Exports (test / admin kullanımı için) ─────────────────────────────────────
export function getActivitySession(channelId: string): ActivitySession | undefined {
  return activityStore._localSessions_TEST_ONLY.get(channelId);
}

export function getAllActivitySessions(): ActivitySession[] {
  return [...activityStore._localSessions_TEST_ONLY.values()];
}

export function _clearAllSessions_TEST_ONLY(): void {
  activityStore._localSessions_TEST_ONLY.clear();
}
