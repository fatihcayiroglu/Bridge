// server/socket/handlers/activities/draw-together.ts — Sprint 83
// Draw Together aktivitesi: gerçek zamanlı çizim canvas'ı + WebSocket sync
//
// Mevcut canvas.ts handler'ından farklıdır:
//   canvas.ts  → kalıcı whiteboard (Redis + HTTP route, channel bazlı)
//   draw-together → aktivite session bazlı, geçici, yüksek frekans broadcast
//
// Olaylar:
//   C→S  draw:stroke        Yeni fırça darbesi (mouse/touch sürükle)
//   C→S  draw:stroke-end    Stroke tamamlandı (mouse/touch bıraktı)
//   C→S  draw:leave         Ayrıl (yalnız bu soket; son katılımcıda oturum biter)
//   C→S  draw:undo          Son stroke'u geri al (sadece kendi)
//   C→S  draw:clear         Tüm canvas'ı temizle (host yetkisi)
//   C→S  draw:tool          Aktif araç/renk/boyut değişimi (broadcast için)
//   S→C  draw:stroke        Başkasından gelen stroke verisi
//   S→C  draw:stroke-end    Başkasından gelen stroke-end
//   S→C  draw:undo          Başkasının undo'su (strokeId belirtir)
//   S→C  draw:clear         Canvas temizlendi
//   S→C  draw:state         Mevcut session snapshot'ı (yeni katılana gönderilir)
//   S→C  draw:cursor        Başkasının cursor pozisyonu (throttle: 50ms)
//   C→S  draw:cursor        Cursor pozisyonu
//   S→C  draw:ended         Oturum bitti (son katılımcı veya activity:ended)
//   C→S  draw:save-board    Çizimi kanalın bir tahtası olarak kaydet (D10-11-07; yazma yetkisi)
//   C→S  draw:open-board    Kayıtlı bir tahtayı, ya da { version } ile önceki bir sürümünü oturuma aç (host; tuvalin
//                           yerini alır; önceki sürüm tahtanın bugünkü sürümünden yeniden kaydedilince geri gelir, D10-20-10)
//   S→C  draw:board-saved   Tahta kaydedildi (odadaki herkese: başlık, sürüm, çizgi sayısı)
//   S→C  draw:board-opened  Tahta açıldı (ardından draw:state gelir)
//   S→C  draw:board-error   Kaydedilemedi/açılamadı: { code }
//
// Oturum yaşam döngüsü activity:* sahibindedir: activity bittiğinde, host
// ayrıldığında veya yeni activity başladığında kanalın draw durumu otoriter
// depodan silinir ve soketler `draw:<channelId>` odasından çıkarılır.
//
// Stroke depolama: session sonunda silinir; ephemeral buffer (MAX_STROKES).
// Session state is Redis-authoritative in clustered deployments; cursor events remain ephemeral broadcasts.

import type { HandlerSocket, HandlerServer } from '../../handler-contracts';
import logger from '../../../lib/logger';
import { canViewChannel } from '../../../lib/permissions';
import { Channels } from '../../../db/repositories';
import { isolateSocketHandler } from '../../handlerIsolation';
import { drawStore, drawSessions } from './draw-store';
import { activityStore } from '../activity-store';
import { PERMS, hasPermission, resolvePermissions } from '../../../lib/permissions';
import { Whiteboards } from '../../../db/repositories/WhiteboardRepository';
import { strokeOf, titleOf, type BoardStroke } from '../../../lib/whiteboards';


// ── Sabitler ──────────────────────────────────────────────────────────────────
const MAX_STROKES_PER_SESSION = 1000;  // bellek sınırı
const MAX_POINTS_PER_STROKE   = 500;   // tek stroke max koordinat sayısı
const MAX_POINTS_PER_SESSION  = 50_000; // every event rewrites the whole session (about 2 MB here)
const MAX_PENDING_CANVAS_MUTATIONS = MAX_POINTS_PER_STROKE + 1; // One full stroke and its end frame.
const CURSOR_THROTTLE_MS      = 50;    // cursor event min aralığı (ms)
const VALID_TOOLS             = new Set(['pen', 'eraser', 'line', 'rect', 'circle', 'fill', 'text']);
const MAX_COLOR_LEN           = 9;     // #rrggbbaa
const MAX_TEXT_LEN            = 200;
const MAX_STROKE_ID_LEN       = 128;
const MAX_COORDINATE_ABS      = 1_000_000;
const MAX_PARTICIPANTS        = 50;     // watch-together parity; session map is unbounded otherwise

// ── Tipler ────────────────────────────────────────────────────────────────────

export interface DrawPoint { x: number; y: number; }

export interface DrawStroke {
  id:          string;
  tool:        string;
  color:       string;
  size:        number;
  opacity:     number;
  points:      DrawPoint[];
  text?:       string;
  userId:      string;
  displayName: string;
  ts:          number;
  complete:    boolean;   // stroke-end alındıktan sonra true
}

export interface DrawSession {
  sessionId:    string;
  channelId:    string;
  strokes:      DrawStroke[];           // tamamlanmış stroklar
  activeStrokes: Map<string, DrawStroke>; // socketId → devam eden stroke
  participants: Map<string, { userId: string; displayName: string; color: string }>;
  createdAt:    number;
  hostSocketId: string;
}

interface ToolState {
  tool:    string;
  color:   string;
  size:    number;
  opacity?: number;
}

// ── Session store ─────────────────────────────────────────────────────────────
// Canonical state lives in draw-store (Redis when configured; local only in explicit single-node mode).

// Cursor throttle per socket
const cursorLastSent = new Map<string, number>();

// ── Yardımcılar ───────────────────────────────────────────────────────────────

function serializeSession(s: DrawSession) {
  return {
    sessionId:   s.sessionId,
    channelId:   s.channelId,
    strokes:     [...s.strokes, ...s.activeStrokes.values()],
    participants: [...s.participants.values()],
    createdAt:   s.createdAt,
  };
}

function validatePoint(p: unknown): p is DrawPoint {
  if (!p || typeof p !== 'object') return false;
  const point = p as Partial<DrawPoint>;
  return typeof point.x === 'number'
    && typeof point.y === 'number'
    && Number.isFinite(point.x)
    && Number.isFinite(point.y)
    && Math.abs(point.x) <= MAX_COORDINATE_ABS
    && Math.abs(point.y) <= MAX_COORDINATE_ABS;
}

function validatePoints(points: unknown, requireNonEmpty = true): string | null {
  if (!Array.isArray(points) || (requireNonEmpty && points.length === 0)) return 'points gerekli';
  if (points.length > MAX_POINTS_PER_STROKE) return 'Çok fazla nokta';
  if (points.some(p => !validatePoint(p))) return 'Geçersiz nokta formatı';
  return null;
}

/** Store and broadcast coordinates only; a client may attach anything else to a point. */
function plainPoints(points: DrawPoint[]): DrawPoint[] {
  return points.map(({ x, y }) => ({ x, y }));
}

function legacyPointOffset(held: DrawPoint[], window: DrawPoint[]): number {
  // Older clients send coordinates without an offset. Match the longest
  // overlap between the stored tail and the start of the incoming window.
  for (let count = Math.min(held.length, window.length); count > 0; count--) {
    const offset = held.length - count;
    if (window.slice(0, count).every(({ x, y }, i) => held[offset + i]?.x === x && held[offset + i]?.y === y)) {
      return offset;
    }
  }
  return held.length;
}

function validateStroke(data: Partial<DrawStroke>): string | null {
  if (!data.id || typeof data.id !== 'string' || data.id.length > MAX_STROKE_ID_LEN) return 'Geçersiz stroke.id';
  if (!data.tool || !VALID_TOOLS.has(data.tool)) return `Geçersiz tool: ${data.tool}`;
  if (!data.color || typeof data.color !== 'string') return 'color gerekli';
  if (data.color.length > MAX_COLOR_LEN || !/^#[0-9a-fA-F]{3,8}$/.test(data.color))
    return 'Geçersiz color formatı';
  if (typeof data.size !== 'number' || !Number.isFinite(data.size) || data.size < 1 || data.size > 100) return 'size: 1–100';
  if (typeof data.opacity !== 'number' || !Number.isFinite(data.opacity) || data.opacity < 0 || data.opacity > 1) return 'opacity: 0–1';
  const pointError = validatePoints(data.points);
  if (pointError) return pointError;
  if (data.text !== undefined && typeof data.text !== 'string') return 'Geçersiz metin';
  if (data.text && data.text.length > MAX_TEXT_LEN) return 'Metin çok uzun';
  return null;
}

function validateToolState(data: Partial<ToolState>): string | null {
  if (!data.tool || !VALID_TOOLS.has(data.tool)) return `Geçersiz tool: ${data.tool}`;
  if (!data.color || typeof data.color !== 'string'
      || data.color.length > MAX_COLOR_LEN || !/^#[0-9a-fA-F]{3,8}$/.test(data.color)) {
    return 'Geçersiz color formatı';
  }
  if (typeof data.size !== 'number' || !Number.isFinite(data.size) || data.size < 1 || data.size > 100) return 'size: 1–100';
  if (data.opacity !== undefined
      && (typeof data.opacity !== 'number' || !Number.isFinite(data.opacity) || data.opacity < 0 || data.opacity > 1)) {
    return 'opacity: 0–1';
  }
  return null;
}

// ── KANAL ERISIM DENETIMI ────────────────────────────────────────────────────
//
// ════════════════════════════════════════════════════════════════════════════
// KAPATILAN GERCEK ACIK (CANLI SUNUCUDA SOMURULDU)
// ════════════════════════════════════════════════════════════════════════════
// `draw:join` istemcinin gonderdigi `channelId` degerine KOSULSUZ guveniyordu:
// kanal uyeligi de sunucu uyeligi de denetlenmiyordu. Oturum yoksa SALDIRGAN
// ADINA olusturuluyor ve saldirgan `draw:<channelId>` odasina giriyordu.
//
// SOMURU (e2e/_draw-tenancy.cjs) — uyesi OLMAYAN bir kullanici:
//   OKUMA : kurban kanalindaki cizimleri aldi (metin araci icerigi dahil)
//   YAZMA : kurbanin tuvaline kendi cizimini enjekte etti
//
// Bu, daha once uc kez gorulen KARDES-YOL asimetrisinin ayni sinifidir:
// `messages-edit.ts` ve `members.ts` ayni kanal erisimi icin zaten
// `canViewChannel` kullaniyordu; aktivite yollari atlanmisti.
//
// ── TASARIM ─────────────────────────────────────────────────────────────────
// KATILMA aninda tam yetki denetimi yapilir (veritabani okumasi). Sonraki
// yuksek frekansli olaylar (stroke/cursor) her karede veritabanina gitmez;
// bunun yerine soketin GERCEKTEN o odada olup olmadigina bakilir. Oda uyeligi
// sunucu tarafi durumdur ve istemci tarafindan uydurulamaz.
async function mayJoinCanvas(socket: HandlerSocket, userId: string, channelId: string): Promise<boolean> {
  if (!channelId || typeof channelId !== 'string' || channelId.length > MAX_STROKE_ID_LEN) return false;
  if (!socket.rooms.has(`voice:${channelId}`)) return false;
  const channel = await Channels.findById(channelId).catch(() => null);
  if (!channel) return false;
  // Sunucu kimligi KANALDAN okunur — istemcinin iddiasindan degil.
  return canViewChannel(userId, String(channel.serverId), channelId).catch(() => false);
}

/** Soket bu tuvalin odasinda mi? Ucuz ve sahtelenemez. */
function inCanvasRoom(socket: HandlerSocket, channelId: string): boolean {
  return Boolean(channelId) && socket.rooms.has(`draw:${channelId}`);
}

function validDrawId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STROKE_ID_LEN;
}

// YASAM DONGUSU TEMIZLIGI: draw oturumu kendi basina yasayamaz. Activity
// bittiginde (host ayrildi / son katilimci kaldi) veya yeni activity
// basladiginda kanalin draw durumu otoriter depodan silinmeli, soketler
// odadan cikarilmali ve istemciye `draw:ended` duyurulmalidir. Aksi halde
// Redis'te 6 saatlik yetim oturum kalir, eski soketler yeni oturumun
// yayinlarini alir ve bayat sessionId yuzunden yeniden katilim
// "Draw session id mismatch" ile reddedilir.

function drawRoom(channelId: string): string {
  return `draw:${channelId}`;
}

/** Oda tahliyesi best-effort: minimal test ikizleri `in()` kurmayabilir. */
function evictDrawRoom(io: HandlerServer | undefined, channelId: string): void {
  try {
    io?.in?.(drawRoom(channelId))?.socketsLeave?.(drawRoom(channelId));
  } catch (err) {
    logger.warn({ err, channelId, event: 'draw.room_evict_failed' }, '[draw-together] room eviction failed');
  }
}

export interface DrawDetachContext {
  io?: HandlerServer;
  /** Ayrilan/fesheden soket: varsa `participant-left` kendisine yankilanmaz. */
  socket?: HandlerSocket;
}

interface DrawDetachOutcome {
  ended: boolean;
  removed: Array<{ userId: string; displayName: string; stillPresent: boolean; droppedStrokeId?: string }>;
  newHostSocketId?: string;
  newHostUserId?: string;
}

/** Kilit altinda eslesen katilimcilari cikarir; host devrini hesaplar. */
async function detachFromDraw(
  channelId: string,
  shouldRemove: (socketId: string) => boolean,
): Promise<DrawDetachOutcome | null> {
  return drawStore.withLock(channelId, async () => {
    const session = await drawStore.get(channelId);
    if (!session) return null;
    const removed: DrawDetachOutcome['removed'] = [];
    let removedHost = false;
    const hostUserId = session.participants.get(session.hostSocketId)?.userId;
    for (const [socketId, participant] of [...session.participants.entries()]) {
      if (!shouldRemove(socketId)) continue;
      if (socketId === session.hostSocketId) removedHost = true;
      const droppedStrokeId = session.activeStrokes.get(socketId)?.id;
      session.participants.delete(socketId);
      session.activeStrokes.delete(socketId);
      removed.push({ userId: participant.userId, displayName: participant.displayName, stillPresent: false, droppedStrokeId });
    }
    if (removed.length === 0) return null;
    const remaining = [...session.participants.entries()];
    for (const item of removed) item.stillPresent = remaining.some(([, p]) => p.userId === item.userId);
    let newHostSocketId: string | undefined;
    let newHostUserId: string | undefined;
    if (removedHost) {
      // The host may already be back on another socket (SFU owner handover).
      newHostSocketId = (remaining.find(([, p]) => p.userId === hostUserId) ?? remaining[0])?.[0];
      if (newHostSocketId) {
        session.hostSocketId = newHostSocketId;
        newHostUserId = session.participants.get(newHostSocketId)?.userId;
      }
    }
    if (session.participants.size === 0) {
      await drawStore.del(channelId);
      return { ended: true, removed };
    }
    await drawStore.set(channelId, session);
    return { ended: false, removed, newHostSocketId, newHostUserId };
  });
}

function publishDrawDetach(channelId: string, outcome: DrawDetachOutcome, ctx: DrawDetachContext): void {
  const room = drawRoom(channelId);
  if (outcome.ended) {
    logger.info(`[draw-together] session ended - channel:${channelId}`);
    ctx.io?.to(room).emit('draw:ended', { channelId });
    evictDrawRoom(ctx.io, channelId);
    ctx.socket?.leave(room);
    return;
  }
  // Ayrilan/fesheden soket kendi ayrilisini bildiren `participant-left` /
  // `host-changed` yankisini ALMAMALIDIR: istemci hala odadaymis gibi gorunup
  // yeniden katilim dongusune girer. `wt` tarafi ayrilani hedef disinda tutuyor;
  // draw tarafi kardes yol asimetrisiyle herkese yayiyordu. Burada ayni sonuc
  // daha basit kuruluyor: soket odadan ONCE cikarilir, oda yayini onu kapsamaz.
  // Boylece io seviyesindeki yayin (gozlemlenebilirlik) de korunur.
  ctx.socket?.leave(room);
  const target = ctx.io?.to(room) ?? ctx.socket?.to(room);
  if (outcome.newHostSocketId !== undefined) {
    target?.emit('draw:host-changed', {
      newHostSocketId: outcome.newHostSocketId, newHostUserId: outcome.newHostUserId,
    });
  }
  for (const participant of outcome.removed) {
    // The unfinished stroke is gone from the session; peers have already drawn it.
    if (participant.droppedStrokeId) {
      target?.emit('draw:undo', {
        strokeId: participant.droppedStrokeId, byUserId: participant.userId, displayName: participant.displayName,
      });
    }
    target?.emit('draw:participant-left', {
      userId: participant.userId, displayName: participant.displayName, stillPresent: participant.stillPresent,
    });
  }
}

/**
 * Tek bir soketin draw katilimini kaldirir. Soket oturumda degilse bile
 * `draw:<channelId>` odasindan cikarilir (bayat oda uyeligi sizmasin).
 * Donus: oturumdan gercekten bir katilimci cikarildi mi.
 */
export async function detachDrawSocket(
  channelId: string,
  socketId: string,
  ctx: DrawDetachContext = {},
): Promise<boolean> {
  if (!validDrawId(channelId) || typeof socketId !== 'string' || socketId.length === 0) return false;
  const outcome = await detachFromDraw(channelId, (candidate) => candidate === socketId);
  if (!outcome) {
    ctx.socket?.leave(drawRoom(channelId));
    return false;
  }
  publishDrawDetach(channelId, outcome, ctx);
  return true;
}

/**
 * Kanalin draw oturumunu tamamen bitirir (activity:ended / yeni activity).
 * Oturum yoksa yalniz bayat oda uyelerini tahliye eder.
 */
export async function endDrawSession(
  channelId: string,
  ctx: DrawDetachContext = {},
): Promise<void> {
  if (!validDrawId(channelId)) return;
  const outcome = await detachFromDraw(channelId, () => true);
  if (outcome) publishDrawDetach(channelId, outcome, ctx);
  else evictDrawRoom(ctx.io, channelId);
}

// ── Ana handler ───────────────────────────────────────────────────────────────

export function registerDrawTogetherHandlers(
  socket: HandlerSocket,
  io:     HandlerServer,
  user:   { _id: string; displayName: string; avatarColor: string },
): void {

  const joinedCanvasChannels = new Set<string>();
  let pendingCanvasMutation = Promise.resolve();
  let pendingCanvasMutationCount = 0;
  let reportedCanvasBacklog = false;

  function onCanvasMutation<T extends { channelId: string }>(event: string, handler: (data: T) => Promise<void>): void {
    socket.on(event, isolateSocketHandler(socket, event, (data: T) => {
      if (!data || !validDrawId(data.channelId) || !inCanvasRoom(socket, data.channelId)) return;
      if (pendingCanvasMutationCount >= MAX_PENDING_CANVAS_MUTATIONS) {
        if (!reportedCanvasBacklog) {
          reportedCanvasBacklog = true;
          socket.emit('draw:error', { message: 'Çizim işlemleri sırada. Biraz sonra tekrar dene.' });
        }
        return;
      }
      // Redis lock acquisition can reorder concurrent calls. Keep mutations
      // from this socket in arrival order before taking the shared channel lock.
      pendingCanvasMutationCount++;
      const current = pendingCanvasMutation.then(() => {
        if (inCanvasRoom(socket, data.channelId)) return handler(data);
      }).finally(() => {
        pendingCanvasMutationCount--;
        if (pendingCanvasMutationCount === 0) reportedCanvasBacklog = false;
      });
      pendingCanvasMutation = current.catch(() => undefined);
      return current;
    }));
  }

  // Remove this socket from a channel's draw session (host hand-over,
  // session end) and tell the remaining participants.
  async function leaveDrawSession(channelId: string): Promise<void> {
    await detachDrawSocket(channelId, socket.id, { io, socket });
  }

  // ── draw:join — aktiviteye katıl, mevcut state'i al ───────────────────────
  // activity:join zaten activities.ts tarafından işlenmiş; bu event
  // canvas state'ini getirmek için ayrıca gönderilir.
  socket.on('draw:join', isolateSocketHandler(socket, 'draw:join', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const { channelId, sessionId } = payload as { channelId?: unknown; sessionId?: unknown };
    if (typeof channelId !== 'string' || !channelId || channelId.length > MAX_STROKE_ID_LEN ||
        typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_STROKE_ID_LEN) return;
    if (!await mayJoinCanvas(socket, user._id, channelId)) return;
    const hostChanged = await drawStore.withLock(channelId, async () => {
      const activity = await activityStore.get(channelId).catch(() => null);
      // Otherwise the first join could create the canvas under an invented or old id and lock
      // everyone in the real activity out of it.
      if (activity && activity.sessionId !== sessionId) throw new Error('Draw session id mismatch');
      const isActivityHost = activity?.hostUserId === user._id;
      let session = await drawStore.get(channelId);
      if (!session) {
        session = {
          sessionId,
          channelId,
          strokes: [],
          activeStrokes: new Map(),
          participants: new Map(),
          createdAt: Date.now(),
          hostSocketId: socket.id,
        };
        logger.info(`[draw-together] session created — channel:${channelId}`);
      } else if (session.sessionId !== sessionId) {
        // A stale/wrong client session id must not join another live activity.
        throw new Error('Draw session id mismatch');
      }
      if (!session.participants.has(socket.id) && session.participants.size >= MAX_PARTICIPANTS) {
        throw new Error('Draw session full');
      }
      session.participants.set(socket.id, {
        userId: user._id, displayName: user.displayName, color: user.avatarColor,
      });
      // The canvas host is the activity host, not whoever's page loaded first.
      const previousHostUserId = session.participants.get(session.hostSocketId)?.userId;
      if (isActivityHost) session.hostSocketId = socket.id;
      await drawStore.set(channelId, session);
      return isActivityHost && previousHostUserId !== user._id;
    });

    joinedCanvasChannels.add(channelId);
    let published = false;
    try {
      await socket.join(drawRoom(channelId));
      // Recheck access after joining so revocations that missed the new room
      // membership are visible before we send the snapshot.
      if (await mayJoinCanvas(socket, user._id, channelId)) {
        published = await drawStore.withLock(channelId, async () => {
          // Canvas changes can arrive during authorization. Read and emit the
          // current snapshot in one lock so it includes all committed changes.
          const session = await drawStore.get(channelId);
          if (session?.sessionId !== sessionId || !session.participants.has(socket.id) ||
              !socket.rooms.has(`voice:${channelId}`) || !inCanvasRoom(socket, channelId)) return false;
          socket.emit('draw:state', serializeSession(session));
          return true;
        });
      }
    } finally {
      if (!published) {
        joinedCanvasChannels.delete(channelId);
        await socket.leave(drawRoom(channelId));
        await leaveDrawSession(channelId);
      }
    }
    if (!published) return;
    if (hostChanged) {
      socket.to(drawRoom(channelId)).emit('draw:host-changed', { newHostSocketId: socket.id, newHostUserId: user._id });
    }
    socket.to(`draw:${channelId}`).emit('draw:participant-joined', {
      userId: user._id, displayName: user.displayName, color: user.avatarColor,
    });
  }));

  // ── draw:leave — açık ayrılma (yalnız bu soket) ────────────────────────────
  socket.on('draw:leave', isolateSocketHandler(socket, 'draw:leave', async (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const { channelId } = payload as { channelId?: unknown };
    if (!validDrawId(channelId)) return;
    if (!inCanvasRoom(socket, channelId)) return;
    joinedCanvasChannels.delete(channelId);
    await leaveDrawSession(channelId);
  }));

  // ── draw:stroke — stroke başladı veya devam ediyor (mouse/touch drag) ────
  onCanvasMutation('draw:stroke', async (data: Partial<DrawStroke> & { channelId: string; strokeId?: string; pointOffset?: number }) => {
    const { channelId, strokeId, pointOffset, ...rawStrokeData } = data;
    const id = rawStrokeData.id ?? strokeId;
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_STROKE_ID_LEN) {
      socket.emit('draw:error', { message: 'Geçersiz stroke.id' });
      return;
    }

    const outcome = await drawStore.withLock(channelId, async () => {
      const session = await drawStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return null;

      // Keep the full path for join snapshots and send small windows to peers.
      const active = session.activeStrokes.get(socket.id);
      const isPointUpdate = active?.id === id
        && rawStrokeData.tool === undefined
        && rawStrokeData.color === undefined
        && rawStrokeData.size === undefined;
      if (isPointUpdate) {
        const error = validatePoints(rawStrokeData.points);
        if (error) return { error };
        const window = plainPoints(rawStrokeData.points!);
        const held = active.points;
        if (pointOffset !== undefined && (!Number.isSafeInteger(pointOffset) || pointOffset < 0 ||
            pointOffset > held.length || pointOffset + window.length > MAX_POINTS_PER_STROKE)) {
          return { error: 'Geçersiz nokta konumu' };
        }
        const offset = pointOffset ?? legacyPointOffset(held, window);
        const overlap = held.length - offset;
        const available = MAX_POINTS_PER_STROKE - held.length;
        const added = window.slice(overlap, overlap + available);
        if (added.length === 0) return null;
        active.points = held.concat(added);
        await drawStore.set(channelId, session);
        return { stroke: { ...active, points: active.points.slice(offset), pointOffset: offset } };
      }

      const strokeData: Partial<DrawStroke> = { ...rawStrokeData, id };
      const error = validateStroke(strokeData);
      if (error) return { error };
      const stroke: DrawStroke = {
        id, tool: strokeData.tool!, color: strokeData.color!, size: strokeData.size!,
        opacity: strokeData.opacity!, points: plainPoints(strokeData.points!), text: strokeData.text,
        userId: user._id, displayName: user.displayName, ts: Date.now(), complete: false,
      };
      session.activeStrokes.set(socket.id, stroke);
      await drawStore.set(channelId, session);
      return { stroke: { ...stroke, pointOffset: 0 } };
    });
    if (outcome?.error) {
      socket.emit('draw:error', { message: outcome.error });
      return;
    }
    if (outcome?.stroke) socket.to(`draw:${channelId}`).emit('draw:stroke', outcome.stroke);
  });

  // ── draw:stroke-end — kullanıcı fare/parmağı bıraktı ─────────────────────
  onCanvasMutation('draw:stroke-end', async (data: { channelId: string; strokeId: string; points?: DrawPoint[] }) => {
    const { channelId, strokeId } = data;
    let points: DrawPoint[] | undefined;
    if (typeof strokeId !== 'string' || strokeId.length === 0 || strokeId.length > MAX_STROKE_ID_LEN) return;
    const changed = await drawStore.withLock(channelId, async () => {
      const session = await drawStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return false;
      const active = session.activeStrokes.get(socket.id);
      if (!active || active.id !== strokeId) return false;
      if (data.points) {
        const error = validatePoints(data.points);
        if (error) {
          socket.emit('draw:error', { message: error });
          return false;
        }
        active.points = points = plainPoints(data.points);
      }
      active.complete = true;
      session.activeStrokes.delete(socket.id);
      if (session.strokes.length >= MAX_STROKES_PER_SESSION) session.strokes.shift();
      session.strokes.push(active);
      let total = session.strokes.reduce((sum, stroke) => sum + stroke.points.length, 0);
      while (total > MAX_POINTS_PER_SESSION) total -= session.strokes.shift()!.points.length;
      await drawStore.set(channelId, session);
      return true;
    });
    if (changed) socket.to(`draw:${channelId}`).emit('draw:stroke-end', { strokeId, points });
  });

  // ── draw:undo — son stroke'u geri al ─────────────────────────────────────
  onCanvasMutation('draw:undo', async ({ channelId }: { channelId: string }) => {
    const removed = await drawStore.withLock(channelId, async () => {
      const session = await drawStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return null;
      let idx = -1;
      for (let i = session.strokes.length - 1; i >= 0; i--) {
        if (session.strokes[i]?.userId === user._id) { idx = i; break; }
      }
      if (idx === -1) return null;
      const [stroke] = session.strokes.splice(idx, 1);
      await drawStore.set(channelId, session);
      return stroke;
    });
    if (!removed) return;
    io.to(`draw:${channelId}`).emit('draw:undo', {
      strokeId: removed.id, byUserId: user._id, displayName: user.displayName,
    });
  });

  // ── draw:clear — tüm canvas'ı temizle (host veya admin) ──────────────────
  onCanvasMutation('draw:clear', async ({ channelId }: { channelId: string }) => {
    const cleared = await drawStore.withLock(channelId, async () => {
      const session = await drawStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return false;
      if (session.hostSocketId !== socket.id) {
        socket.emit('draw:error', { message: 'Canvas temizlemek için host yetkisi gerekli.' });
        return false;
      }
      session.strokes = [];
      session.activeStrokes.clear();
      await drawStore.set(channelId, session);
      return true;
    });
    if (!cleared) return;
    io.to(`draw:${channelId}`).emit('draw:clear', { byUserId: user._id, displayName: user.displayName, ts: Date.now() });
    logger.info(`[draw-together] canvas cleared — channel:${channelId} by:${user._id}`);
  });

  // ── Tahtalar (D10-11-07): bir oturumun çizimi kanalın tahtası olarak kalır ──
  // Kaydedilen çizgi kimin çizdiğini taşımaz (lib/whiteboards.ts). Yetkiler REST yoluyla aynıdır
  // (routes/whiteboards.ts): yazabilen kaydeder; kaydeden veya mesajları yönetebilen eskisinin üstüne yazar.
  async function rightsIn(channelId: string): Promise<{ read: boolean; write: boolean; manage: boolean }> {
    const channel = await Channels.findById(channelId).catch(() => null) as { serverId?: unknown } | null;
    if (!channel?.serverId) return { read: false, write: false, manage: false };
    const perms = await resolvePermissions(user._id, String(channel.serverId), channelId).catch(() => 0);
    const read = hasPermission(perms, PERMS.VIEW_CHANNELS) && hasPermission(perms, PERMS.READ_HISTORY);
    return { read, write: read && hasPermission(perms, PERMS.SEND_MESSAGES), manage: read && hasPermission(perms, PERMS.MANAGE_MESSAGES) };
  }
  const boardError = (code: string) => socket.emit('draw:board-error', { code });

  onCanvasMutation('draw:save-board', async (data: { channelId: string; title?: unknown; boardId?: unknown; version?: unknown }) => {
    const { channelId } = data;
    const title = titleOf(data.title);
    if (!title) { boardError('TITLE'); return; }
    const rights = await rightsIn(channelId);
    if (!rights.write) { boardError('FORBIDDEN'); return; }
    const session = await drawStore.get(channelId);
    if (!session || !session.participants.has(socket.id)) return;
    const strokes = session.strokes.flatMap((s): BoardStroke[] => { const one = strokeOf(s); return one ? [one] : []; });
    let saved;
    if (data.boardId !== undefined) {
      if (!validDrawId(data.boardId) || !Number.isSafeInteger(data.version) || (data.version as number) < 1) { boardError('INVALID'); return; }
      const before = await Whiteboards.find(channelId, data.boardId);
      if (!before) { boardError('NOT_FOUND'); return; }
      if (before.createdBy !== user._id && !rights.manage) { boardError('FORBIDDEN'); return; }
      saved = await Whiteboards.change(channelId, data.boardId, data.version as number, title, strokes);
    } else {
      saved = await Whiteboards.create(channelId, title, strokes, user._id);
    }
    if (!saved.ok) { boardError(saved.why === 'changed' ? 'CHANGED' : saved.why === 'full' ? 'FULL' : 'NOT_FOUND'); return; }
    const { strokes: _kept, ...summary } = saved.value;
    io.to(drawRoom(channelId)).emit('draw:board-saved', { board: summary, byUserId: user._id, displayName: user.displayName });
  });

  onCanvasMutation('draw:open-board', async (data: { channelId: string; boardId?: unknown; version?: unknown }) => {
    const { channelId } = data;
    if (!validDrawId(data.boardId)) { boardError('INVALID'); return; }
    if (data.version !== undefined && (!Number.isSafeInteger(data.version) || (data.version as number) < 1)) { boardError('INVALID'); return; }
    const boardId = data.boardId;
    if (!(await rightsIn(channelId)).read) { boardError('FORBIDDEN'); return; }
    const current = await Whiteboards.find(channelId, boardId);
    if (!current) { boardError('NOT_FOUND'); return; }
    // An earlier version is drawn in place of the board as it is; saving it again keeps it, from the board's own version.
    const earlier = data.version === undefined ? null : await Whiteboards.version(channelId, boardId, data.version as number);
    if (data.version !== undefined && !earlier) { boardError('NOT_FOUND'); return; }
    const board = earlier ? { ...current, title: earlier.title, strokes: earlier.strokes } : current;
    const opened = await drawStore.withLock(channelId, async () => {
      const session = await drawStore.get(channelId);
      if (!session || !session.participants.has(socket.id)) return null;
      // Like clearing, opening takes the place of what is drawn: the host's to do.
      if (session.hostSocketId !== socket.id) { boardError('HOST_ONLY'); return null; }
      const now = Date.now();
      // A board's strokes belong to nobody in the session, so nobody's undo takes one away.
      session.strokes = board.strokes.map((s, i) => ({
        id: `board-${boardId.slice(0, 40)}-${i}`, tool: s.tool, color: s.color, size: s.size, opacity: s.opacity,
        points: s.points, ...(s.text ? { text: s.text } : {}), userId: '', displayName: '', ts: now, complete: true,
      }));
      session.activeStrokes.clear();
      await drawStore.set(channelId, session);
      return session;
    });
    if (!opened) return;
    const room = drawRoom(channelId);
    io.to(room).emit('draw:board-opened', {
      boardId, title: board.title, version: current.version, ...(earlier ? { earlier: earlier.version } : {}), byUserId: user._id,
    });
    io.to(room).emit('draw:state', serializeSession(opened));
  });

  // ── draw:tool — araç/renk/boyut değişimi (cursor indicator için) ──────────
  socket.on('draw:tool', isolateSocketHandler(socket, 'draw:tool', (state: ToolState & { channelId: string }) => {
    if (!state || typeof state !== 'object') return;
    const { channelId, ...toolState } = state;
    if (!inCanvasRoom(socket, channelId)) return;
    const error = validateToolState(toolState);
    if (error) {
      socket.emit('draw:error', { message: error });
      return;
    }
    // Diğerlerine hangi aracın seçildiğini bildir (cursor rengi vs.)
    socket.to(`draw:${channelId}`).emit('draw:tool', {
      userId:      user._id,
      displayName: user.displayName,
      tool: toolState.tool,
      color: toolState.color,
      size: toolState.size,
      ...(toolState.opacity === undefined ? {} : { opacity: toolState.opacity }),
    });
  }));

  // ── draw:cursor — cursor pozisyonu (throttle) ─────────────────────────────
  socket.on('draw:cursor', isolateSocketHandler(socket, 'draw:cursor', (data: { channelId: string; x: number; y: number }) => {
    if (!data || typeof data !== 'object') return;
    const { channelId, x, y } = data;
    if (!inCanvasRoom(socket, channelId)) return;
    if (!validatePoint({ x, y })) return;

    const now = Date.now();
    const last = cursorLastSent.get(socket.id) ?? 0;
    if (now - last < CURSOR_THROTTLE_MS) return;  // throttle
    cursorLastSent.set(socket.id, now);

    socket.to(`draw:${channelId}`).emit('draw:cursor', {
      userId:      user._id,
      displayName: user.displayName,
      x, y,
    });
  }));

  // ── disconnect ─────────────────────────────────────────────────────────────
  socket.on('disconnect', isolateSocketHandler(socket, 'disconnect', async () => {
    cursorLastSent.delete(socket.id);
    const channels = [...joinedCanvasChannels];
    joinedCanvasChannels.clear();
    for (const channelId of channels) await leaveDrawSession(channelId);
  }));
}

// ── Export: local single-node/test mirror (compatibility + tests) ─────────────
export { drawSessions };
