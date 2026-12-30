// server/socket/handlers/activities/watch-together.ts — Round 9 (Birim 2)
// Watch Together aktivitesi: otoriter oynatma durumu + WebSocket senkronu
//
// draw-together.ts ile aynı güvenlik mimarisi:
//   · KATILMA anında tam yetki denetimi (ses odası üyeliği + canViewChannel —
//     veritabanı okuması). Sonraki olaylar her karede DB'ye gitmez; bunun
//     yerine soketin GERÇEKTEN wt odasında olup olmadığına bakılır (oda
//     üyeliği sunucu tarafı durumdur, istemci uyduramaz).
//   · Otoriter durum Redis'te (watch-store); tüm mutasyonlar withLock altında.
//
// Olaylar:
//   C→S  wt:join           {channelId, sessionId} — katıl + wt:state snapshot
//   C→S  wt:leave          {channelId}            — ayrıl (yalnız bu soket)
//   C→S  wt:load           {channelId, videoId}   — HOST: video seç
//   C→S  wt:play           {channelId, positionMs} — HOST: oynat
//   C→S  wt:pause          {channelId, positionMs} — HOST: duraklat
//   C→S  wt:seek           {channelId, positionMs} — HOST: atla
//   C→S  wt:sync-request   {channelId}            — herkes; otoriter durum iste
//   C→S  wt:queue-add      {channelId, videoId}   — herkes: sıraya ekle (D10-21-09)
//   C→S  wt:queue-remove   {channelId, itemId}    — host her öğeyi, diğerleri kendi eklediğini
//   C→S  wt:queue-move     {channelId, itemId, toIndex} — HOST: sırayı değiştir
//   C→S  wt:next           {channelId}            — HOST: sıradaki videoyu yükle
//   C→S  wt:handover       {channelId, toUserId}  — HOST: denetimi başka katılımcıya ver (D10-21-12)
//   S→C  wt:queue          {queue, revision}      — sıra değişti
//   S→C  wt:state          otoriter anlık görüntü (join / sync-response)
//   S→C  wt:load/play/pause/seek  host eylemi yayını (revision sıralı)
//   S→C  wt:participant-joined / wt:participant-left / wt:host-changed
//   S→C  wt:ended          oturum bitti (son katılımcı veya activity:ended)
//   S→C  wt:error          doğrulama/yetki reddi (kullanıcıya)
//
// SIRALAMA VE SAPMA: her durum mutasyonu revision'ı (monoton sayaç) artırır;
// istemci düşük revision'lı geç mesajı atlayabilir. positionMs her zaman
// updatedAt anındaki otoriter konumdur; istemci playing iken elapsed ekleyerek
// sapmayı düzeltir.
//
// KAPSAM NOTU (ürün kararı, Round 8 kaydı korunur): bu birim YALNIZ sunucu
// arka ucudur. İstemci montajı (panel + köprü + sayfa protokol eşlemesi)
// YouTube CSP frame-src istisnası sahibin onayına dek KAPALIDIR — handler
// istemci bağlanana kadar hareketsizdir (doğal özellik anahtarı).

import type { HandlerSocket, HandlerServer } from '../../handler-contracts';
import logger from '../../../lib/logger';
import { canViewChannel } from '../../../lib/permissions';
import { Channels } from '../../../db/repositories';
import { isolateSocketHandler } from '../../handlerIsolation';
import { watchStore } from './watch-store';
import { MediaLibrary } from '../../../db/repositories/MediaLibraryRepository';
import { historyRef } from '../../../lib/mediaLibrary';
import { activityStore } from '../activity-store';
import { randomUUID } from 'node:crypto';

// ── Sabitler ──────────────────────────────────────────────────────────────────
const MAX_ID_LEN          = 128;          // channelId / sessionId üst sınırı
const MAX_VIDEO_ID_LEN    = 16;
const VIDEO_ID_RE         = /^[a-zA-Z0-9_-]{11}$/;
const MAX_POSITION_MS     = 86_400_000;   // 24 saat — tek video üst sınırı
const MAX_PARTICIPANTS    = 50;           // tek oturum katılımcı üst sınırı
export const QUEUE_MAX    = 50;           // sıradaki video üst sınırı
export const QUEUE_PER_PERSON = 10;       // bir kişinin sıraya koyabileceği

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface WatchSession {
  sessionId:    string;
  channelId:    string;
  videoId:      string | null;
  playing:      boolean;
  /** updatedAt ANINDAKİ otoriter konum (playing iken istemci elapsed ekler). */
  positionMs:   number;
  updatedAt:    number;
  /** Monoton sıralama sayacı — her durum mutasyonunda +1. */
  revision:     number;
  participants: Map<string, { userId: string; displayName: string }>; // socketId → katılımcı
  hostSocketId: string;
  createdAt:    number;
  /** What plays next, in order (D10-21-09). */
  queue:        WatchQueueItem[];
  /** The host handed control over: the activity host does not take it back by rejoining (D10-21-12). */
  handedOver:   boolean;
}

export interface WatchQueueItem { id: string; videoId: string; addedBy: string; addedByName: string }

interface WatchUser { _id: string; displayName: string; avatarColor: string }

function serializeSession(s: WatchSession) {
  // Control authority is server-owned state. Clients must be able to render
  // the host badge and disable controls without guessing. Expose the host's
  // USER id (stable across reconnects), never the internal socket id.
  const hostUserId = s.participants.get(s.hostSocketId)?.userId ?? null;
  return {
    sessionId:    s.sessionId,
    channelId:    s.channelId,
    videoId:      s.videoId,
    playing:      s.playing,
    positionMs:   s.positionMs,
    updatedAt:    s.updatedAt,
    revision:     s.revision,
    participants: [...s.participants.values()],
    hostUserId,
    createdAt:    s.createdAt,
    queue:        s.queue,
  };
}

const validVideoId = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_VIDEO_ID_LEN && VIDEO_ID_RE.test(v);

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LEN;
}

function validPositionMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
    && Number.isSafeInteger(value) && value >= 0 && value <= MAX_POSITION_MS;
}

// ── KANAL ERİŞİM DENETİMİ (draw-together mayJoinCanvas ile aynı sözleşme) ─────
async function mayJoinWatch(socket: HandlerSocket, userId: string, channelId: string): Promise<boolean> {
  if (!socket.rooms.has(`voice:${channelId}`)) return false;
  const channel = await Channels.findById(channelId).catch(() => null);
  if (!channel) return false;
  // Sunucu kimliği KANALDAN okunur — istemcinin iddiasından değil.
  return canViewChannel(userId, String(channel.serverId), channelId).catch(() => false);
}

/** Soket bu oturumun wt odasında mı? Ucuz ve sahtelenemez. */
function inWatchRoom(socket: HandlerSocket, channelId: string): boolean {
  return validId(channelId) && socket.rooms.has(`wt:${channelId}`);
}

// ── YAŞAM DÖNGÜSÜ TEMİZLİĞİ ──────────────────────────────────────────────────
// Watch oturumu kendi başına yaşayamaz: activity sona erdiğinde (host ayrıldı /
// son katılımcı kaldı) veya yeni bir activity başladığında kanalın watch durumu
// otoriter depodan silinmeli, soketler odadan çıkarılmalı ve istemciye
// `wt:ended` duyurulmalıdır. Aksi hâlde Redis'te 6 saatlik yetim oturum kalır,
// eski soketler yeni oturumun yayınlarını alır ve bayat sessionId yüzünden
// yeniden katılım "Watch session id mismatch" ile reddedilir.

function watchRoom(channelId: string): string {
  return `wt:${channelId}`;
}

/** Oda tahliyesi best-effort: minimal test ikizleri `in()` kurmayabilir. */
function evictWatchRoom(io: HandlerServer | undefined, channelId: string): void {
  try {
    io?.in?.(watchRoom(channelId))?.socketsLeave?.(watchRoom(channelId));
  } catch (err) {
    logger.warn({ err, channelId, event: 'watch.room_evict_failed' }, '[watch-together] room eviction failed');
  }
}

export interface WatchDetachContext {
  io?: HandlerServer;
  /** Ayrılan/fesheden soket: varsa `participant-left` kendisine yankılanmaz. */
  socket?: HandlerSocket;
}

interface DetachOutcome {
  ended: boolean;
  removed: Array<{ userId: string; displayName: string }>;
  newHostUserId?: string;
}

/** Kilit altında eşleşen katılımcıları çıkarır; host devrini hesaplar. */
async function detachFromWatch(
  channelId: string,
  shouldRemove: (socketId: string, participant: { userId: string }) => boolean,
): Promise<DetachOutcome | null> {
  return watchStore.withLock(channelId, async () => {
    const session = await watchStore.get(channelId);
    if (!session) return null;
    const removed: Array<{ userId: string; displayName: string }> = [];
    let removedHost = false;
    const hostUserId = session.participants.get(session.hostSocketId)?.userId;
    for (const [socketId, participant] of [...session.participants.entries()]) {
      if (!shouldRemove(socketId, participant)) continue;
      if (socketId === session.hostSocketId) removedHost = true;
      session.participants.delete(socketId);
      removed.push({ userId: participant.userId, displayName: participant.displayName });
    }
    if (removed.length === 0) return null;
    let newHostUserId: string | undefined;
    if (removedHost) {
      // The host may already be back on another socket (SFU owner handover).
      const remaining = [...session.participants.entries()];
      const nextHostSocketId = (remaining.find(([, p]) => p.userId === hostUserId) ?? remaining[0])?.[0];
      if (nextHostSocketId) {
        session.hostSocketId = nextHostSocketId;
        newHostUserId = session.participants.get(nextHostSocketId)?.userId;
      }
    }
    if (session.participants.size === 0) {
      await watchStore.del(channelId);
      return { ended: true, removed };
    }
    await watchStore.set(channelId, session);
    return { ended: false, removed, newHostUserId };
  });
}

function publishDetach(channelId: string, outcome: DetachOutcome, ctx: WatchDetachContext): void {
  const room = watchRoom(channelId);
  if (outcome.ended) {
    logger.info(`[watch-together] session ended — channel:${channelId}`);
    ctx.io?.to(room).emit('wt:ended', { channelId });
    evictWatchRoom(ctx.io, channelId);
    ctx.socket?.leave(room);
    return;
  }
  // Ayrılan soket varsa onun dışındakilere yayınla; yoksa odanın tamamına.
  const target = ctx.socket ? ctx.socket.to(room) : ctx.io?.to(room);
  if (outcome.newHostUserId !== undefined) {
    target?.emit('wt:host-changed', { newHostUserId: outcome.newHostUserId });
  }
  for (const participant of outcome.removed) {
    target?.emit('wt:participant-left', {
      userId: participant.userId, displayName: participant.displayName,
    });
  }
  ctx.socket?.leave(room);
}

/**
 * Tek bir soketin watch katılımını kaldırır. Soket oturumda değilse bile
 * `wt:<channelId>` odasından çıkarılır (bayat oda üyeliği sızmasın).
 * Dönüş: oturumdan gerçekten bir katılımcı çıkarıldı mı.
 */
export async function detachWatchSocket(
  channelId: string,
  socketId: string,
  ctx: WatchDetachContext = {},
): Promise<boolean> {
  if (!validId(channelId) || typeof socketId !== 'string' || socketId.length === 0) return false;
  const outcome = await detachFromWatch(channelId, (candidate) => candidate === socketId);
  if (!outcome) {
    ctx.socket?.leave(watchRoom(channelId));
    return false;
  }
  publishDetach(channelId, outcome, ctx);
  return true;
}

/**
 * Kanalın watch oturumunu tamamen bitirir (activity:ended / yeni activity).
 * Oturum yoksa yalnız bayat oda üyelerini tahliye eder.
 */
export async function endWatchSession(
  channelId: string,
  ctx: WatchDetachContext = {},
): Promise<void> {
  if (!validId(channelId)) return;
  const outcome = await detachFromWatch(channelId, () => true);
  if (outcome) publishDetach(channelId, outcome, ctx);
  else evictWatchRoom(ctx.io, channelId);
}

// ── Ana handler ───────────────────────────────────────────────────────────────

export function registerWatchTogetherHandlers(
  socket: HandlerSocket,
  io:     HandlerServer,
  user:   WatchUser,
): void {

  const joinedWatchChannels = new Set<string>();

  function emitError(message: string): void {
    socket.emit('wt:error', { message });
  }

  /** Host-only durum mutasyonu: doğrula, otoriter durumu güncelle, yayınla. */
  async function hostMutation(
    channelId: string,
    event: 'wt:load' | 'wt:play' | 'wt:pause' | 'wt:seek',
    apply: (session: WatchSession) => string | null,
    broadcastPayload: (session: WatchSession) => Record<string, unknown>,
  ): Promise<void> {
    if (!inWatchRoom(socket, channelId)) return;
    const outcome = await watchStore.withLock(channelId, async () => {
      const session = await watchStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return null;
      if (session.hostSocketId !== socket.id) return { hostDenied: true as const };
      const error = apply(session);
      if (error) return { error };
      session.updatedAt = Date.now();
      session.revision += 1;
      await watchStore.set(channelId, session);
      return { payload: broadcastPayload(session), watchers: [...new Set([...session.participants.values()].map((p) => p.userId))], videoId: session.videoId };
    });
    if (!outcome) return;
    if ('hostDenied' in outcome) { emitError('Bu eylem için host yetkisi gerekli.'); return; }
    if ('error' in outcome && typeof outcome.error === 'string') { emitError(outcome.error); return; }
    io.to(`wt:${channelId}`).emit(event, outcome.payload);
    // D10-21-08: a video that starts goes into the play history of those watching who keep one (off by default).
    const watched = event === 'wt:load' && 'watchers' in outcome && outcome.videoId ? historyRef('watch', outcome.videoId) : null;
    if (watched && 'watchers' in outcome) {
      void MediaLibrary.record(outcome.watchers, 'watch', watched, null)
        .catch((err: unknown) => logger.warn({ err, event: 'media.history.record_failed' }, 'A play history line could not be kept'));
    }
  }

  /** Bu soketi oturumdan çıkarır; host devri ve oturum sonu duyurur. */
  async function leaveWatchSession(channelId: string): Promise<void> {
    await detachWatchSocket(channelId, socket.id, { io, socket });
  }

  // ── wt:join — katıl, otoriter durumu al ───────────────────────────────────
  // activity:join zaten activities.ts tarafından işlenir; bu olay oynatma
  // durumunu getirmek için ayrıca gönderilir.
  socket.on('wt:join', isolateSocketHandler(socket, 'wt:join', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const { channelId, sessionId } = payload as { channelId?: unknown; sessionId?: unknown };
    if (!validId(channelId) || !validId(sessionId)) return;
    if (!await mayJoinWatch(socket, user._id, channelId)) return;

    const hostChanged = await watchStore.withLock(channelId, async () => {
      const activity = await activityStore.get(channelId).catch(() => null);
      // Same rule as draw:join: only the running activity's id may create or join its state.
      if (activity && activity.sessionId !== sessionId) throw new Error('Watch session id mismatch');
      const isActivityHost = activity?.hostUserId === user._id;
      let session = await watchStore.get(channelId);
      if (!session) {
        session = {
          sessionId, channelId,
          videoId: null, playing: false, positionMs: 0,
          updatedAt: Date.now(), revision: 0,
          participants: new Map(),
          hostSocketId: socket.id,
          createdAt: Date.now(),
          queue: [], handedOver: false,
        };
        logger.info(`[watch-together] session created — channel:${channelId}`);
      } else if (session.sessionId !== sessionId) {
        // Bayat/yanlış istemci oturum kimliği başka canlı aktiviteye katılamaz.
        throw new Error('Watch session id mismatch');
      }
      if (!session.participants.has(socket.id) && session.participants.size >= MAX_PARTICIPANTS) {
        throw new Error('Watch session full');
      }
      session.participants.set(socket.id, { userId: user._id, displayName: user.displayName });
      // The playback host is the activity host, not whoever joined first.
      const previousHostUserId = session.participants.get(session.hostSocketId)?.userId;
      if (isActivityHost && !session.handedOver) session.hostSocketId = socket.id;
      await watchStore.set(channelId, session);
      return isActivityHost && !session.handedOver && previousHostUserId !== user._id;
    });

    joinedWatchChannels.add(channelId);
    let published = false;
    try {
      await socket.join(watchRoom(channelId));
      // Odaya girdikten sonra yetkiyi YENİDEN doğrula (draw:join ile aynı pencere).
      if (await mayJoinWatch(socket, user._id, channelId)) {
        published = await watchStore.withLock(channelId, async () => {
          // Host actions can land during authorization: send the current state, not
          // the one read before it (same contract as draw:join).
          const session = await watchStore.get(channelId);
          if (session?.sessionId !== sessionId || !session.participants.has(socket.id) ||
              !socket.rooms.has(`voice:${channelId}`) || !inWatchRoom(socket, channelId)) return false;
          socket.emit('wt:state', serializeSession(session));
          return true;
        });
      }
    } finally {
      if (!published) {
        joinedWatchChannels.delete(channelId);
        socket.leave(watchRoom(channelId));
        await leaveWatchSession(channelId);
      }
    }
    if (!published) return;
    if (hostChanged) socket.to(watchRoom(channelId)).emit('wt:host-changed', { newHostUserId: user._id });
    socket.to(`wt:${channelId}`).emit('wt:participant-joined', {
      userId: user._id, displayName: user.displayName, avatarColor: user.avatarColor,
    });
  }));

  // ── wt:leave — açık ayrılma (yalnız bu soket) ──────────────────────────────
  socket.on('wt:leave', isolateSocketHandler(socket, 'wt:leave', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const { channelId } = payload as { channelId?: unknown };
    if (!validId(channelId)) return;
    if (!inWatchRoom(socket, channelId)) return;
    joinedWatchChannels.delete(channelId);
    await leaveWatchSession(channelId);
  }));

  // ── wt:load — video seç (HOST) ──────────────────────────────────────────────
  socket.on('wt:load', isolateSocketHandler(socket, 'wt:load', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, videoId } = payload as { channelId?: unknown; videoId?: unknown };
    if (!validId(channelId)) return;
    if (typeof videoId !== 'string' || videoId.length > MAX_VIDEO_ID_LEN || !VIDEO_ID_RE.test(videoId)) {
      if (inWatchRoom(socket, channelId)) emitError('Geçersiz video kimliği.');
      return;
    }
    await hostMutation(channelId, 'wt:load', (session) => {
      session.videoId = videoId;
      session.playing = false;
      session.positionMs = 0;
      return null;
    }, (session) => ({ videoId: session.videoId, revision: session.revision, byUserId: user._id }));
  }));

  // ── wt:play — oynat (HOST) ──────────────────────────────────────────────────
  socket.on('wt:play', isolateSocketHandler(socket, 'wt:play', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, positionMs } = payload as { channelId?: unknown; positionMs?: unknown };
    if (!validId(channelId)) return;
    if (!validPositionMs(positionMs)) {
      if (inWatchRoom(socket, channelId)) emitError('Geçersiz positionMs.');
      return;
    }
    await hostMutation(channelId, 'wt:play', (session) => {
      if (!session.videoId) return 'Henüz video yüklenmedi.';
      session.playing = true;
      session.positionMs = positionMs;
      return null;
    }, (session) => ({ positionMs: session.positionMs, updatedAt: session.updatedAt, revision: session.revision }));
  }));

  // ── wt:pause — duraklat (HOST) ──────────────────────────────────────────────
  socket.on('wt:pause', isolateSocketHandler(socket, 'wt:pause', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, positionMs } = payload as { channelId?: unknown; positionMs?: unknown };
    if (!validId(channelId)) return;
    if (!validPositionMs(positionMs)) {
      if (inWatchRoom(socket, channelId)) emitError('Geçersiz positionMs.');
      return;
    }
    await hostMutation(channelId, 'wt:pause', (session) => {
      if (!session.videoId) return 'Henüz video yüklenmedi.';
      session.playing = false;
      session.positionMs = positionMs;
      return null;
    }, (session) => ({ positionMs: session.positionMs, updatedAt: session.updatedAt, revision: session.revision }));
  }));

  // ── wt:seek — atla (HOST) ───────────────────────────────────────────────────
  socket.on('wt:seek', isolateSocketHandler(socket, 'wt:seek', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, positionMs } = payload as { channelId?: unknown; positionMs?: unknown };
    if (!validId(channelId)) return;
    if (!validPositionMs(positionMs)) {
      if (inWatchRoom(socket, channelId)) emitError('Geçersiz positionMs.');
      return;
    }
    await hostMutation(channelId, 'wt:seek', (session) => {
      if (!session.videoId) return 'Henüz video yüklenmedi.';
      session.positionMs = positionMs;
      return null;
    }, (session) => ({ positionMs: session.positionMs, updatedAt: session.updatedAt, revision: session.revision }));
  }));

  // ── wt:sync-request — her katılımcı; otoriter anlık görüntü ────────────────
  // Host olmayan kullanıcılar sapmayı düzeltmek için bunu kullanır.
  socket.on('wt:sync-request', isolateSocketHandler(socket, 'wt:sync-request', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId } = payload as { channelId?: unknown };
    if (!validId(channelId)) return;
    if (!inWatchRoom(socket, channelId)) return;
    const session = await watchStore.get(channelId);
    if (!session || !session.participants.has(socket.id)) return;
    socket.emit('wt:state', serializeSession(session));
  }));

  /** A change of the queue under the lock; `null` means nothing to say, a string is a refusal. */
  async function queueMutation(
    channelId: string,
    apply: (session: WatchSession, isHost: boolean) => string | null,
  ): Promise<void> {
    if (!inWatchRoom(socket, channelId)) return;
    const outcome = await watchStore.withLock(channelId, async () => {
      const session = await watchStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return null;
      const error = apply(session, session.hostSocketId === socket.id);
      if (error) return { error };
      session.revision += 1;
      await watchStore.set(channelId, session);
      return { payload: { queue: session.queue, revision: session.revision } };
    });
    if (!outcome) return;
    if ('error' in outcome && typeof outcome.error === 'string') { emitError(outcome.error); return; }
    io.to(`wt:${channelId}`).emit('wt:queue', outcome.payload);
  }

  // ── wt:queue-add — sıraya ekle (herkes) ─────────────────────────────────────
  socket.on('wt:queue-add', isolateSocketHandler(socket, 'wt:queue-add', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, videoId } = payload as { channelId?: unknown; videoId?: unknown };
    if (!validId(channelId)) return;
    if (!validVideoId(videoId)) { if (inWatchRoom(socket, channelId)) emitError('Geçersiz video kimliği.'); return; }
    await queueMutation(channelId, (session) => {
      if (session.queue.length >= QUEUE_MAX) return 'Sıra dolu.';
      if (session.queue.filter((q) => q.addedBy === user._id).length >= QUEUE_PER_PERSON) return 'Sıraya en fazla 10 video ekleyebilirsin.';
      session.queue.push({ id: randomUUID(), videoId, addedBy: user._id, addedByName: user.displayName });
      return null;
    });
  }));

  // ── wt:queue-remove — host her öğeyi, diğerleri kendi eklediğini ────────────
  socket.on('wt:queue-remove', isolateSocketHandler(socket, 'wt:queue-remove', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, itemId } = payload as { channelId?: unknown; itemId?: unknown };
    if (!validId(channelId) || !validId(itemId) || !inWatchRoom(socket, channelId)) return;
    await queueMutation(channelId, (session, isHost) => {
      const at = session.queue.findIndex((q) => q.id === itemId);
      if (at < 0) return 'Bu video artık sırada değil.';
      if (!isHost && session.queue[at]!.addedBy !== user._id) return 'Yalnız kendi eklediğini çıkarabilirsin.';
      session.queue.splice(at, 1);
      return null;
    });
  }));

  // ── wt:queue-move — sırayı değiştir (HOST) ──────────────────────────────────
  socket.on('wt:queue-move', isolateSocketHandler(socket, 'wt:queue-move', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, itemId, toIndex } = payload as { channelId?: unknown; itemId?: unknown; toIndex?: unknown };
    if (!validId(channelId) || !validId(itemId) || !Number.isSafeInteger(toIndex) || (toIndex as number) < 0) return;
    if (!inWatchRoom(socket, channelId)) return;
    await queueMutation(channelId, (session, isHost) => {
      if (!isHost) return 'Bu eylem için host yetkisi gerekli.';
      const at = session.queue.findIndex((q) => q.id === itemId);
      if (at < 0) return 'Bu video artık sırada değil.';
      const [item] = session.queue.splice(at, 1);
      session.queue.splice(Math.min(toIndex as number, session.queue.length), 0, item!);
      return null;
    });
  }));

  // ── wt:next — sıradakini yükle (HOST) ───────────────────────────────────────
  socket.on('wt:next', isolateSocketHandler(socket, 'wt:next', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId } = payload as { channelId?: unknown };
    if (!validId(channelId) || !inWatchRoom(socket, channelId)) return;
    await hostMutation(channelId, 'wt:load', (session) => {
      const next = session.queue.shift();
      if (!next) return 'Sırada video yok.';
      session.videoId = next.videoId;
      session.playing = false;
      session.positionMs = 0;
      return null;
    }, (session) => ({ videoId: session.videoId, revision: session.revision, byUserId: user._id, queue: session.queue }));
  }));

  // ── wt:handover — denetimi başka bir katılımcıya ver (HOST) ─────────────────
  socket.on('wt:handover', isolateSocketHandler(socket, 'wt:handover', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const { channelId, toUserId } = payload as { channelId?: unknown; toUserId?: unknown };
    if (!validId(channelId) || !validId(toUserId)) return;
    if (!inWatchRoom(socket, channelId)) return;
    const outcome = await watchStore.withLock(channelId, async () => {
      const session = await watchStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return null;
      if (session.hostSocketId !== socket.id) return { error: 'Bu eylem için host yetkisi gerekli.' };
      if (toUserId === user._id) return { error: 'Denetim zaten sende.' };
      const target = [...session.participants.entries()].find(([, p]) => p.userId === toUserId);
      if (!target) return { error: 'Bu kişi izlemiyor.' };
      session.hostSocketId = target[0];
      session.handedOver = true;
      session.revision += 1;
      await watchStore.set(channelId, session);
      return { newHostUserId: toUserId };
    });
    if (!outcome) return;
    if ('error' in outcome && typeof outcome.error === 'string') { emitError(outcome.error); return; }
    io.to(`wt:${channelId}`).emit('wt:host-changed', { newHostUserId: outcome.newHostUserId, byUserId: user._id });
  }));

  // ── disconnect ─────────────────────────────────────────────────────────────
  socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async () => {
    const channels = [...joinedWatchChannels];
    joinedWatchChannels.clear();
    for (const channelId of channels) await leaveWatchSession(channelId);
  }));
}
