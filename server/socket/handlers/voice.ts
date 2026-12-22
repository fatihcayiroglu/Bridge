// server/socket/handlers/voice.ts
//
// voiceRooms: Redis-backed (cluster-safe), in-memory Map fallback.
// stageRooms pattern'iyle aynı yaklaşım — bkz. stage.ts
//
// Redis key: bridge:voice:room:<channelId>  (JSON, TTL=4 saat)
// Peer kaydı: { socketId, userId, displayName, avatarColor }

import { readMusicQueue } from '../../music';
import { cache, isRedisAvailable } from '../../lib/redisAdapter';
import { validateSocketPayload, socketSchemas } from '../../middleware/validate';
import { Channels, Members } from '../../db/repositories';
import { resolvePermissions, hasPermission, PERMS } from '../../lib/permissions';
import { isolateSocketHandler } from '../handlerIsolation';
import { envSafeInt } from '../../lib/envNumbers';
import { channelLiveForMedia, channelMediaLiveWindow } from '../../lib/channelContentAvailability';
import { armMediaExpiryEviction } from '../mediaExpiryEviction';
import { detachActivitiesForVoiceChannel } from '../activityDetach';
import { isMemberTimedOut } from '../../lib/memberTimeout';


const VOICE_ROOM_TTL_S = 4 * 60 * 60; // 4 saat — aktif ses kanalı
// Sprint 121 FIX 20: Ses kanalı katılımcı limiti — env ile yapılandırılabilir
const MAX_VOICE_PEERS = envSafeInt('MAX_VOICE_PEERS', 25, { min: 1, max: 10_000 });
// P7 D2: how long an admitted peer's channel liveness may be reused before the
// next relay re-reads PostgreSQL (bounds the database load of ICE bursts). The
// reuse never extends past the channel's authoritative expiresAt: see
// liveVoiceChannel.
const VOICE_LIVE_RECHECK_MS = 2_000;

/** Relayed metadata is advisory and bound to the already-authorized voice peer.
 * Never forward arbitrary client objects or giant stream identifiers. */
function boundedMediaStreams(value: unknown): { cameraId?: string; screenId?: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const bounded = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128;
  const result = {
    ...(bounded(raw.cameraId) ? { cameraId: raw.cameraId } : {}),
    ...(bounded(raw.screenId) ? { screenId: raw.screenId } : {}),
  };
  return Object.keys(result).length ? result : undefined;
}


// In-memory fallback (Redis yoksa / test ortamında)
const _fallback = new Map<string, VoicePeer[]>();

interface VoicePeer {
  socketId:    string;
  userId:      string;
  displayName: string;
  avatarColor: string;
}

// ── Redis yardımcıları ─────────────────────────────────────────

async function _loadRoom(channelId: string): Promise<VoicePeer[]> {
  if (isRedisAvailable()) {
    return (await cache.getAuthoritative<VoicePeer[]>(`voice:room:${channelId}`)) ?? [];
  }
  // A configured cluster must never silently fork voice membership into a
  // process-local copy when Redis coordination is temporarily unavailable.
  if (process.env.REDIS_URL) throw new Error('Voice Redis coordination unavailable');
  return _fallback.get(channelId) ?? [];
}

async function _saveRoom(channelId: string, peers: VoicePeer[]): Promise<void> {
  if (isRedisAvailable()) {
    if (peers.length === 0) await cache.delAuthoritative(`voice:room:${channelId}`);
    else await cache.setAuthoritative(`voice:room:${channelId}`, peers, VOICE_ROOM_TTL_S);
    return;
  }
  if (process.env.REDIS_URL) throw new Error('Voice Redis coordination unavailable');
  if (peers.length === 0) _fallback.delete(channelId);
  else _fallback.set(channelId, peers);
}

async function _mutateRoom<T>(channelId: string, fn: (peers: VoicePeer[]) => Promise<T> | T): Promise<T> {
  return cache.withKeyLock(`voice-room:${channelId}`, async () => fn(await _loadRoom(channelId)));
}

// ── Public API ─────────────────────────────────────────────────

async function leaveVoice(
  socket: { id: string; userId?: string; currentVoiceChannel?: string | null; currentVoiceServer?: string | null; leave(room: string): void; to(room: string): { emit(ev: string, data: unknown): void }; leaveActivitiesForChannel?: (channelId: string) => Promise<void> },
  channelId: string,
  serverId:  string | undefined,
  io:        { to(room: string | string[]): { emit(ev: string, data: unknown): void } } | undefined
): Promise<void> {
  const updated = await _mutateRoom(channelId, async (peers) => {
    const next = peers.filter(p => p.socketId !== socket.id);
    await _saveRoom(channelId, next);
    return next;
  });

  socket.leave(`voice:${channelId}`);
  socket.to(`voice:${channelId}`).emit('voice:peer-left', { socketId: socket.id, userId: socket.userId });
  if (serverId && io) io.to([`voice:${channelId}`, `channel:${channelId}`]).emit('voice:room-update', { channelId, peers: updated });

  // Activities are a voice-room feature: their authorization is derived from
  // `voice:<channelId>` socket room membership (`_authorizeActivityChannel`).
  // Every P2P voice departure goes through this function — explicit leave, a
  // switch to another channel, an eviction and disconnect — so this is the one
  // place that keeps the activity participation from outliving the voice room.
  await detachActivitiesForVoiceChannel(socket, channelId, 'voice.leave');

  socket.currentVoiceChannel = null;
  socket.currentVoiceServer  = null;
}

function registerVoiceHandlers(
  socket: {
    id: string;
    userId?: string;
    currentVoiceChannel?: string | null;
    currentVoiceServer?: string | null;
    rooms: Set<string>;
    on<TPayload = unknown>(event: string, handler: (payload: TPayload) => void): void;
    emit(ev: string, data: unknown): void;
    join(room: string): void;
    leave(room: string): void;
    to(room: string): { emit(ev: string, data: unknown): void };
  },
  io: { to(room: string | string[]): { emit(ev: string, data: unknown): void } },
  user: { _id: string; displayName: string; avatarColor: string },
  capabilities: { sfuReady?: boolean } = {},
) {
  // One socket has exactly one canonical P2P voice room. A monotonic generation
  // cancels stale async joins and explicit leave invalidates an in-flight join.
  let voiceJoinGeneration = 0;

  // SFU client activation must be negotiated, never inferred from the mere
  // presence of a browser library. Self-hosters may intentionally omit the
  // optional mediasoup server dependency; in that case P2P remains the live
  // path instead of timing out on unregistered `sfu:*` events. This handler is
  // registered unconditionally because the capability question itself must be
  // answerable even when SFU handlers are absent.
  socket.on('voice:get-capabilities', isolateSocketHandler(socket, 'voice:get-capabilities', () => {
    socket.emit('voice:capabilities', { p2p: true, sfu: capabilities.sfuReady === true });
  }));
/**
 * FAZ G6 — SES KANALINA KATILIM YETKISI (kanonik, fail-closed).
 *
 * BULUNAN KUSUR: `voice:join` HICBIR yetki denetimi yapmiyordu. Payload'daki
 * `channelId`/`serverId` dogrudan kullaniliyordu. Sonuc:
 *   · herhangi bir kimligi dogrulanmis kullanici, UYESI OLMADIGI sunucudaki
 *     herhangi bir ses kanalina katilabiliyordu;
 *   · `voice:existing-peers` ile KATILIMCI LISTESINI (userId, displayName)
 *     aliyordu;
 *   · peer listesine eklenip WebRTC sinyallesmesine baslayabiliyordu — yani
 *     gorusmeye FIILEN girebiliyordu.
 *
 * `serverId` payload'dan GELIR ve oda adi olarak kullanilir; bu yuzden
 * kanalin GERCEK `serverId`si ile eslesmesi ayrica dogrulanir — aksi hâlde
 * saldirgan yayini baska bir sunucunun odasina yonlendirebilirdi.
 */
async function mayJoinVoice(userId: string, channelId: string, claimedServerId: string): Promise<boolean> {
  if (!channelId || typeof channelId !== 'string') return false;
  const channel = await Channels.findById(channelId).catch(() => null);
  if (!channel) return false;
  // Istemcinin bildirdigi serverId, kanalin GERCEK sunucusu olmalidir.
  if (String(channel.serverId) !== String(claimedServerId)) return false;
  // P7 D2: an expired or tombstoned channel admits nobody, whatever the
  // permissions say. Read from PostgreSQL (row, tombstone, database clock).
  if (!await channelLiveForMedia(channelId, String(channel.serverId))) return false;
  const membership = await Members.findOne(userId, String(channel.serverId)).catch(() => null);
  // Timeout (moderation mute) is a channel-media ban on BOTH transports. The
  // SFU authority (`handlers/mediasoup/authority.ts`) already refuses a timed-out
  // member and the timeout route evicts them from `voice:`; without this check
  // the eviction was undone by one `voice:join` on the P2P path. A malformed
  // persisted value throws (fail closed) rather than silently disabling it.
  if (!membership || isMemberTimedOut((membership as { timeoutUntil?: unknown }).timeoutUntil)) return false;
  const perms = await resolvePermissions(userId, String(channel.serverId), channelId).catch(() => 0);
  if (!hasPermission(perms, PERMS.VIEW_CHANNELS)) return false;
  return hasPermission(perms, PERMS.CONNECT);
}

/**
 * FAZ G6 — SINYAL HEDEFI AYNI SES ODASINDA OLMALIDIR.
 *
 * `webrtc:offer/answer/ice` payload'daki `targetSocketId`ye KOSULSUZ
 * iletiliyordu. Yani bir kullanici, hicbir odada olmasa bile herhangi bir
 * sokete SDP/ICE enjekte edebiliyordu (capraz-oda sinyallesmesi).
 *
 * Kural: hem GONDEREN hem HEDEF, gonderenin GERCEK mevcut ses odasinda
 * bulunmalidir. Oda kimligi payload'dan degil soketin durumundan alinir.
 */
/**
 * The socket's P2P voice room — only while it still HOLDS the Socket.IO room.
 * A revocation decided on another node removes the room through the adapter but
 * cannot clear this node's `currentVoiceChannel` field (P1 multi-node, STALE-02);
 * the cached field alone must never authorize a broadcast into the room.
 */
function activeVoiceChannel(socket: { currentVoiceChannel?: string | null; rooms?: Set<string> }): string | null {
  const channelId = socket.currentVoiceChannel;
  if (!channelId) return null;
  return socket.rooms?.has(`voice:${channelId}`) ? channelId : null;
}

/**
 * P7 D2: the socket's voice room, only while its channel is still live.
 * Admission alone is not enough: a peer admitted before the channel expired
 * keeps its room until an eviction reaches it. A relay from such a peer is
 * refused here and the peer leaves the room, so it can negotiate nothing
 * further. A positive answer is reused for at most VOICE_LIVE_RECHECK_MS and
 * never past the channel's authoritative expiry: the reuse deadline is the
 * local monotonic time at which the read was SENT plus (expiresAt - database
 * now), so it can only end early. The expiry API's one-hour minimum lifetime
 * means no expiry can be moved inside that window, and a tombstone only
 * follows expiresAt. A refusal is never cached.
 */
let liveVoiceCheck: { channelId: string; until: number } | null = null;
async function liveVoiceChannel(): Promise<string | null> {
  const channelId = activeVoiceChannel(socket);
  if (!channelId) return null;
  if (liveVoiceCheck?.channelId === channelId && liveVoiceCheck.until > performance.now()) return channelId;
  const serverId = socket.currentVoiceServer ?? '';
  // A group-DM call (SFU room with no server) has no channel lifecycle; the
  // SFU authorizes it by group membership on every operation.
  if (!serverId) return channelId;
  const sentAt = performance.now();
  const window = await channelMediaLiveWindow(channelId, serverId);
  if (window.live) {
    const reuse = Math.min(VOICE_LIVE_RECHECK_MS, window.remainingMs ?? VOICE_LIVE_RECHECK_MS);
    liveVoiceCheck = { channelId, until: sentAt + reuse };
    return channelId;
  }
  liveVoiceCheck = null;
  // Idempotent; a join in flight re-validates its own room before admitting.
  await leaveVoice(socket, channelId, serverId, io);
  return null;
}

async function signalAllowed(targetSocketId: unknown): Promise<{ target: string; room: string } | null> {
  const room = await liveVoiceChannel();
  if (!room || typeof targetSocketId !== 'string' || !targetSocketId) return null;
  // Oda uyeligi ALAN GERCEGIDIR: Socket.IO ic yapilarini ( io.sockets.sockets )
  // yoklamak yerine, sesin kendi peer listesi kullanilir. Hem daha saglam hem
  // de tek dogruluk kaynagi.
  const peers = await _loadRoom(room).catch(() => [] as VoicePeer[]);
  const senderIn = peers.some(p => p.socketId === socket.id);
  const targetIn = peers.some(p => p.socketId === targetSocketId);
  if (!senderIn || !targetIn || activeVoiceChannel(socket) !== room) return null;
  // The authoritative room can change during the asynchronous roster read.
  // Tag only the room that was checked, never the socket's later room.
  return { target: targetSocketId, room };
}

  socket.on('voice:join', isolateSocketHandler(socket, 'voice:join', (payload: { channelId: string; serverId: string; requestId?: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.voiceJoin).valid) return;
    const { channelId, serverId, requestId } = payload;
    const generation = ++voiceJoinGeneration;
    return (async () => {
      // Authorize the destination before disturbing an already-valid current room.
      // Rejection is explicit so the client never keeps a microphone/UI state
      // that the server did not actually admit into the room. The same safe
      // response covers missing/inaccessible channels to avoid an oracle.
      if (!await mayJoinVoice(user._id, channelId, serverId)) {
        socket.emit('voice:join-rejected', { channelId, requestId, code: 'FORBIDDEN' });
        return;
      }
      if (generation !== voiceJoinGeneration) return;

      const previousChannel = socket.currentVoiceChannel;
      const previousServer = socket.currentVoiceServer ?? undefined;
      if (previousChannel && previousChannel !== channelId) {
        // ── Kapasite retti canlı bir aramayı düşürmemeli ─────────────────────
        // ÖLÇÜLEN KUSUR: sıra "önce eski odadan ayrıl, sonra hedefte kapasite
        // denetle" idi. Hedef doluysa kullanıcı `voice:full` alıyordu ama artık
        // HİÇBİR odada değildi: süren bir aramadan sessizce düşüyordu.
        // Yetkisiz hedef zaten yukarıda reddediliyor; burada yalnız ÖN OKUMA
        // yapılır. Kesin karar aşağıdaki kilitli mutasyonda verilir; yarış
        // durumunda kullanıcı yine reddedilir, ama mevcut odası korunur.
        const destination = await _loadRoom(channelId).catch(() => null);
        if (destination && !destination.some(p => p.socketId === socket.id) && destination.length >= MAX_VOICE_PEERS) {
          socket.emit('voice:full', { channelId, max: MAX_VOICE_PEERS, requestId });
          socket.emit('voice:join-rejected', { channelId, requestId, code: 'FULL', max: MAX_VOICE_PEERS });
          return;
        }
        if (generation !== voiceJoinGeneration) return;
        await leaveVoice(socket, previousChannel, previousServer, io);
        if (generation !== voiceJoinGeneration) return;
      }

      const peerInfo: VoicePeer = {
        socketId: socket.id, userId: user._id, displayName: user.displayName, avatarColor: user.avatarColor,
      };
      const mutation = await _mutateRoom(channelId, async (peers) => {
        if (generation !== voiceJoinGeneration) return { status: 'stale' as const, peers, existing: peers };
        if (peers.some(p => p.socketId === socket.id)) {
          return { status: 'already' as const, peers, existing: peers.filter(p => p.socketId !== socket.id) };
        }
        if (peers.length >= MAX_VOICE_PEERS) return { status: 'full' as const, peers, existing: peers };
        const nextPeers = [...peers, peerInfo];
        await _saveRoom(channelId, nextPeers);
        return { status: 'joined' as const, peers: nextPeers, existing: peers };
      });

      if (mutation.status === 'stale') return;
      if (mutation.status === 'full') {
        // Keep the legacy event for old clients, but new clients use the
        // request-correlated rejection as the authoritative mutation result.
        socket.emit('voice:full', { channelId, max: MAX_VOICE_PEERS, requestId });
        socket.emit('voice:join-rejected', { channelId, requestId, code: 'FULL', max: MAX_VOICE_PEERS });
        return;
      }

      const nextPeers = mutation.peers;

      // A leave/newer join may have happened while the distributed mutation
      // completed. Remove the stale insertion under the same room lock.
      if (generation !== voiceJoinGeneration) {
        await _mutateRoom(channelId, async (current) => {
          const next = current.filter(p => p.socketId !== socket.id);
          await _saveRoom(channelId, next);
        });
        return;
      }

      socket.currentVoiceChannel = channelId;
      socket.currentVoiceServer = serverId;
      socket.join(`voice:${channelId}`);

      // Authorize again now that the admission is visible. Every revocation
      // (kick, ban, leave, a CONNECT or VIEW change) writes first and then
      // evicts the sockets it finds in `voice:<id>` or by `currentVoiceChannel`.
      // One that ran while this join waited for the roster lock found neither,
      // so it could not evict this socket; its write is visible to this read.
      // A revocation written after this read finds the socket and evicts it.
      const stillAllowed = await mayJoinVoice(user._id, channelId, serverId);
      if (generation !== voiceJoinGeneration) return;   // a leave or a newer join owns the cleanup
      if (!stillAllowed || activeVoiceChannel(socket) !== channelId) {
        await leaveVoice(socket, channelId, serverId, io);   // idempotent if an eviction already ran
        socket.emit('voice:join-rejected', { channelId, requestId, code: 'FORBIDDEN' });
        return;
      }

      // Live media ends at the channel's expiry instant (mediaExpiryEviction.ts).
      await armMediaExpiryEviction(io, channelId, serverId);
      if (generation !== voiceJoinGeneration) return;   // a leave or a newer join owns the cleanup

      // Publish authoritative admission BEFORE asking this client to create
      // offers. Previously `voice:existing-peers` was emitted while
      // `currentVoiceChannel` was still null, so the first offers could be
      // rejected by `signalAllowed()` even though room persistence succeeded.
      socket.emit('voice:joined', { channelId, requestId, max: MAX_VOICE_PEERS });
      socket.emit('voice:existing-peers', mutation.existing.map(p => ({
        socketId: p.socketId, userId: p.userId, displayName: p.displayName, avatarColor: p.avatarColor,
      })));
      if (mutation.status === 'joined') {
        socket.to(`voice:${channelId}`).emit('voice:peer-joined', peerInfo);
        io.to([`voice:${channelId}`, `channel:${channelId}`]).emit('voice:room-update', { channelId, peers: nextPeers });
      }

      const q = await readMusicQueue(channelId);
      if (q.current) socket.emit('music:play', { channelId, track: q.current });
    })();
  }));

  socket.on('voice:leave', isolateSocketHandler(socket, 'voice:leave', (payload: { channelId: string; serverId: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.voiceJoin).valid) return;
    ++voiceJoinGeneration;

    // ── CAPRAZ KIRACI SIZINTISI KAPATILDI ────────────────────────────────
    // Burasi istemcinin bildirdigi `channelId` ve `serverId` degerlerine
    // KOSULSUZ guveniyordu. `voice:join` ayni sinif icin `mayJoinVoice` ile
    // korunuyordu (kanalin GERCEK sunucusu iddia edilenle eslesmeli), ama
    // kardes yol olan `leave` bu denetimden yoksun kalmisti.
    //
    // SOMURU: saldirgan, uyesi OLMADIGI bir sunucudaki ses kanalinin
    // kimligini ve KENDI sunucusunun kimligini gonderiyordu. `leaveVoice`
    // kurban kanalinin gercek katilimci listesini yukluyor ve sonucu
    // saldirganin kendi sunucu odasina yayinliyordu:
    //
    //     io.to('server:<saldirgan>').emit('voice:room-update',
    //       { channelId: <kurban>, peers: <GERCEK KATILIMCILAR> })
    //
    // Saldirgan o odanin uyesi oldugu icin baska bir sunucudaki ses
    // kanalinin userId/displayName listesini aliyordu.
    //
    // DOGRU KAYNAK: soketin KENDI sunucu tarafi durumu. Bir kullanici
    // yalnizca GERCEKTEN icinde oldugu odadan ayrilabilir. Baglanti kopmasi
    // yolu (`infra.ts`) zaten bu guvenilir durumu kullaniyordu.
    const channelId = socket.currentVoiceChannel;
    if (!channelId) return;                    // hicbir odada degil — no-op
    return leaveVoice(socket, channelId, socket.currentVoiceServer ?? undefined, io);
  }));

  socket.on('webrtc:offer', isolateSocketHandler(socket, 'webrtc:offer', (payload: { targetSocketId: string; offer: unknown; channelId?: string; mediaStreams?: unknown }) => {
    if (!validateSocketPayload(payload, socketSchemas.webrtcSignal).valid) return;
    return (async () => {
      const allowed = await signalAllowed(payload.targetSocketId);
      if (!allowed || (payload.channelId !== undefined && payload.channelId !== allowed.room)) return;
      io.to(allowed.target).emit('webrtc:offer', { fromSocketId: socket.id, offer: payload.offer, channelId: allowed.room,
        mediaStreams: boundedMediaStreams(payload.mediaStreams) });
    })();
  }));
  socket.on('webrtc:answer', isolateSocketHandler(socket, 'webrtc:answer', (payload: { targetSocketId: string; answer: unknown; channelId?: string; mediaStreams?: unknown }) => {
    if (!validateSocketPayload(payload, socketSchemas.webrtcSignal).valid) return;
    return (async () => {
      const allowed = await signalAllowed(payload.targetSocketId);
      if (!allowed || (payload.channelId !== undefined && payload.channelId !== allowed.room)) return;
      io.to(allowed.target).emit('webrtc:answer', { fromSocketId: socket.id, answer: payload.answer, channelId: allowed.room,
        mediaStreams: boundedMediaStreams(payload.mediaStreams) });
    })();
  }));
  socket.on('webrtc:ice-candidate', isolateSocketHandler(socket, 'webrtc:ice-candidate', (payload: { targetSocketId: string; candidate: unknown; channelId?: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.webrtcSignal).valid) return;
    return (async () => {
      const allowed = await signalAllowed(payload.targetSocketId);
      if (!allowed || (payload.channelId !== undefined && payload.channelId !== allowed.room)) return;
      io.to(allowed.target).emit('webrtc:ice-candidate', { fromSocketId: socket.id, candidate: payload.candidate, channelId: allowed.room });
    })();
  }));

  socket.on('voice:state-update', isolateSocketHandler(socket, 'voice:state-update', (payload: { channelId: string; muted: boolean; deafened: boolean; screensharing: boolean; video: boolean }) => {
    if (!validateSocketPayload(payload, socketSchemas.voiceStateUpdate).valid) return;
    const { muted, deafened, screensharing, video } = payload;
    // FAZ G6 — oda payload'dan ALINMAZ: kullanici yalniz GERCEKTEN icinde
    // oldugu odaya durum yayabilir. Aksi halde hic katilmadigi bir odaya
    // sahte mute/screenshare durumu enjekte edilebilirdi.
    return (async () => {
      const channelId = await liveVoiceChannel();
      // A state update belongs to the room in which it was produced, not
      // whichever room the sender occupies after an async liveness check.
      if (!channelId || payload.channelId !== channelId || activeVoiceChannel(socket) !== channelId) return;
      socket.to(`voice:${channelId}`).emit('voice:peer-state', { channelId, socketId: socket.id, userId: user._id, muted, deafened, screensharing, video });
    })();
  }));

  socket.on('voice:activity', isolateSocketHandler(socket, 'voice:activity', (payload: { channelId: string; speaking: boolean }) => {
    if (!validateSocketPayload(payload, socketSchemas.voiceActivity).valid) return;
    return (async () => {
      const room = await liveVoiceChannel();
      // Do not broadcast delayed VAD events captured in a prior voice room.
      if (!room || payload.channelId !== room || activeVoiceChannel(socket) !== room) return;
      socket.to(`voice:${room}`).emit('voice:activity', { channelId: room, socketId: socket.id, userId: user._id, speaking: payload.speaking });
    })();
  }));

  // ── Voice E2E key exchange ─────────────────────────────────
  socket.on('voice:e2e-key', isolateSocketHandler(socket, 'voice:e2e-key', (payload: { channelId: string; targetUserId: string; encryptedKey: string }) => {
    if (!validateSocketPayload(payload, socketSchemas.voiceE2eKey).valid) return;
    const { channelId, targetUserId, encryptedKey } = payload;
    return (async () => {
      // FAZ G6 — GONDEREN de odada olmalidir; aksi halde disaridan anahtar
      // enjekte edilebilirdi.
      if (await liveVoiceChannel() !== channelId) return;
      const room   = await _loadRoom(channelId);
      if (!room.some(p => p.socketId === socket.id)) return;
      const target = room.find(p => p.userId === targetUserId);
      if (target?.socketId) {
        io.to(target.socketId).emit('voice:e2e-key', { fromUserId: user._id, encryptedKey });
      }
    })();
  }));
}

// voiceRooms export: geriye dönük uyumluluk için (in-memory fallback referansı)
// Hem Map API'sini (.get/.set/.entries/.delete) hem eski object erişimini
// (voiceRooms[channelId], Object.keys, delete voiceRooms[channelId]) destekler.
type VoiceRoomsCompat = Map<string, VoicePeer[]> & Record<string, VoicePeer[] | undefined>;
const voiceRooms = new Proxy(_fallback as unknown as VoiceRoomsCompat, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && !(prop in target)) return _fallback.get(prop);
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
  set(_target, prop, value) {
    if (typeof prop === 'string') { _fallback.set(prop, value as VoicePeer[]); return true; }
    return false;
  },
  deleteProperty(_target, prop) {
    if (typeof prop === 'string') return _fallback.delete(prop);
    return false;
  },
  ownKeys() { return [..._fallback.keys()]; },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop === 'string' && _fallback.has(prop)) return { enumerable: true, configurable: true };
    return undefined;
  },
}) as VoiceRoomsCompat;
const voiceActivity = new Map<string, number>();

// ── TEST ERISIMCILERI ───────────────────────────────────────────────────────
// Oda durumu Redis/bellek arkasindadir; testler onu dogrudan kuramaz.
// Bunlar YALNIZCA test icindir ve urun yolunda kullanilmaz.
export async function __setVoiceRoomForTest(channelId: string, peers: VoicePeer[]): Promise<void> {
  await _saveRoom(channelId, peers);
}
export async function __getVoiceRoomForTest(channelId: string): Promise<VoicePeer[]> {
  return _loadRoom(channelId);
}

/**
 * KANONİK AKTİF SESLİ ODA SAYISI (metrik için).
 *
 * ── KAPATILAN GERÇEK KUSUR (Final21, Faz 6 — F21-6-01) ───────────────────────
 * `bridge_voice_rooms` göstergesi `Object.keys(voiceRooms).length` okuyordu.
 * `voiceRooms` ise yalnızca `_fallback` haritasını saran bir Proxy'dir ve
 * `_saveRoom` içindeki şu satır yüzünden REDIS YAPILANDIRILDIĞINDA O HARİTAYA
 * HİÇ YAZILMAZ:
 *
 *     if (isRedisAvailable()) { ...redis'e yaz...; return; }   // <- erken donus
 *     if (process.env.REDIS_URL) throw ...
 *     _fallback.set(channelId, peers);                          // sadece redis YOKKEN
 *
 * Sonuç: tek düğümlü geliştirmede (REDIS_URL yok) gösterge DOĞRU çalışıyor,
 * ama çok düğümlü her ÜRETİM kurulumunda SONSUZA DEK 0 okuyordu. ÖLÇÜLDÜ:
 * bir akran odadayken Redis'te `bridge:cache:voice:room:<id>` anahtarı VARDI,
 * `bridge_voice_rooms` ise 0 diyordu.
 *
 * Bedeli: sesli kapasite üretim panolarında GÖRÜNMEZ; oda sayısına dayanan
 * hiçbir alarm ASLA ateşlenmez; SFU aşırı yüklenmesi fark edilmez. "Yerelde
 * çalışıyor, üretimde bozuk" sınıfının tam örneği.
 *
 * ── MALİYET ─────────────────────────────────────────────────────────────────
 * Kazıma başına sınırsız iş yapılmaz: sonuç KISA SÜRELİ önbelleklenir, yani
 * kazıma aralığı ne olursa olsun Redis'e en fazla ROOM_COUNT_TTL_MS'de bir
 * SCAN gider. `KEYS` kullanılmaz (Redis'i bloklardı).
 */
const ROOM_COUNT_TTL_MS = 10_000;
let _roomCount = { value: 0, at: 0 };

export async function getVoiceRoomCount(): Promise<number> {
  if (!isRedisAvailable()) {
    // Otorite yapılandırılmış ama şu an yoksa UYDURMA sayı verilmez:
    // son bilinen değer döner (metrik "0" diye yalan söylemez).
    if (process.env.REDIS_URL) return _roomCount.value;
    return _fallback.size;
  }
  const now = Date.now();
  if (now - _roomCount.at < ROOM_COUNT_TTL_MS) return _roomCount.value;
  try {
    const value = await cache.countKeys('voice:room:*');
    _roomCount = { value, at: now };
    return value;
  } catch {
    return _roomCount.value;
  }
}

/** Canonical read path for REST/other modules; consults Redis first, fallback second. */
export async function getVoiceRoomPeers(channelId: string): Promise<VoicePeer[]> {
  return _loadRoom(channelId);
}

export { registerVoiceHandlers, leaveVoice, voiceRooms, voiceActivity };
