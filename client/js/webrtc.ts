// client/js/webrtc.ts
// Bridge WebRTC Manager — P2P Voice, Video, Screen Share
// Sprint 33: window.* temizliği — BridgeRegistry + typed imports

import { acquireScreen } from './core/media/screen-source.ts';
import type { BridgeSocket } from './webrtc-base';
import { BridgeRegistry } from './core/bridge-registry.ts';
import { t } from './core/i18n/index';
// Faz 8.3: kanonik bildirim yolu. `app()?.toast` legacy `bridgeApp` global
// sözleşmesini arıyordu ve o anahtarı HİÇBİR ŞEY kaydetmiyor → tüm ses
// hataları sessizce yutuluyordu (mikrofon reddi dahil).
import { toast } from './core/utils.ts';
import { voicePanelAdapter, clearVoicePanelBuffer, type VoicePanelAdapter } from './core/voice-panel-adapter.ts';
import { applyVoiceOutputDevice, readSavedSpeakerDevice } from './core/voice-actions.ts';
import { getAPI, currentServerChannels as _getServerChannels } from './core/globals.ts';
import { apiFetch } from './core/api-fetch.ts';
import { P2P_SCREEN_PRESETS as SCREEN_PRESETS, SCREEN_BITRATES, SCREEN_FPS, type ScreenQuality } from './core/rtc-screen-quality.ts';

import { createLogger } from './core/logger.ts';
import { micErrorMessage } from './core/mic-error.ts';
import { captureOf, mergeFmtp, p2pOpus, readProfile } from './core/voice/audio-profiles.ts';
const log = createLogger('WebRTC');


// ── Domain types ──────────────────────────────────────────────────────────────
export interface PeerInfo {
  socketId: string;
  userId?: string;
  producers?: Array<{ producerId: string; kind: string }>;
}

interface PeerState {
  muted?: boolean;
  deafened?: boolean;
  screensharing?: boolean;
  video?: boolean;
}

interface IceConfig {
  iceServers: RTCIceServer[];
  // Sprint 120: I7 — FORCE_TURN sunucu yanıtından gelen iceTransportPolicy
  iceTransportPolicy?: RTCIceTransportPolicy;
}

// ── ICE configuration ─────────────────────────────────────────────────────────
let ICE_SERVERS: IceConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
  iceTransportPolicy: 'all',
};

const iceConfigReady: Promise<void> = (async (): Promise<void> => {
  try {
    const API   = getAPI();
    const r = await apiFetch(`${API}/api/rtc/ice-config`);
    if (r.ok) {
      const cfg: IceConfig = await r.json();
      if (cfg?.iceServers?.length) {
        ICE_SERVERS = {
          iceServers: cfg.iceServers,
          iceTransportPolicy: cfg.iceTransportPolicy ?? 'all',
        };
        log.log('[WebRTC] ICE config yüklendi —', cfg.iceServers.length, 'sunucu, policy:', ICE_SERVERS.iceTransportPolicy);
      }
    }
  } catch { /* silent — Google STUN fallback */ }
})();

// A WebRTC `disconnected` state is often transient (Wi-Fi roam, brief mobile
// handoff, ICE pair re-check). Do not tear a participant down immediately.
const PEER_DISCONNECT_GRACE_MS = 8_000;
const MAX_ICE_RESTART_ATTEMPTS = 1;
const VOICE_JOIN_ACK_TIMEOUT_MS = 10_000;

// ── Typed registry accessors (window.* yerine) ────────────────────────────────
// Her modül kendi init() içinde BridgeRegistry.register() çağırır.
// webrtc.ts yalnızca tüketir — window'a dokunmaz.

interface BridgeNSModule {
  enabled?: boolean;
  process(stream: MediaStream): Promise<MediaStream>;
}
interface BridgeVoiceE2EModule {
  initVoiceE2E(channelId: string | null, peers: PeerInfo[]): Promise<boolean>;
  renderVoiceE2EBadge(): void;
  registerSocketEvents(socket: BridgeSocket, userId: string): void;
}
interface BridgeVideoQualityModule {
  getConstraints(): MediaTrackConstraints;
}
interface VoiceActivityUIModule {
  init(socket: BridgeSocket): void;
}
// Voice UI: the canonical adapter shared with the SFU engine (core/voice-panel-adapter.ts).
type BridgeAppModule = VoicePanelAdapter;

// Helper: registry'den null-safe al
function reg<T>(name: string): T | null {
  return BridgeRegistry.get<(...args: unknown[]) => unknown>(name) as T | null;
}

function app(): BridgeAppModule { return voicePanelAdapter; }

// Shared with the SFU path (core/mic-error.ts); re-exported for existing importers.
export { micErrorMessage };
function ns(): BridgeNSModule | null         { return reg<BridgeNSModule>('BridgeNS'); }
function voiceE2E(): BridgeVoiceE2EModule | null  { return reg<BridgeVoiceE2EModule>('BridgeVoiceE2E'); }
function videoQuality(): BridgeVideoQualityModule | null { return reg<BridgeVideoQualityModule>('BridgeVideoQuality'); }
function vauiMod(): VoiceActivityUIModule | null         { return reg<VoiceActivityUIModule>('VoiceActivityUI'); }
function startVAD(): ((stream: MediaStream, channelId: string) => void) | null {
  return reg<(stream: MediaStream, channelId: string) => void>('_bridgeStartLocalVAD');
}
function stopVAD(): (() => void) | null {
  return reg<() => void>('_bridgeStopLocalVAD');
}
// currentServerChannels — globals.ts'den direkt import edilir (registry gereksiz)

// ══════════════════════════════════════════════════════════════════════════════
// BridgeRTC — P2P WebRTC Manager
// ══════════════════════════════════════════════════════════════════════════════
class BridgeRTC {
  readonly socket: BridgeSocket;
  /** The connection that holds this client's `voice:<channel>` room (P8-06 spatial voice relays on it). */
  get mediaSocket(): BridgeSocket { return this.socket; }
  peers: Map<string, RTCPeerConnection>     = new Map();
  localStream: MediaStream | null           = null;
  screenStream: MediaStream | null          = null;
  currentChannelId: string | null           = null;
  currentServerId: string | null            = null;
  muted                                     = false;
  deafened                                  = false;
  /**
   * Paylasim sesi GERCEKTEN yakalandi mi?
   *
   * Kutu isaretli olmasi YETMEZ: tarayici/platform/secilen yuzey ses track'i
   * vermeyebilir. Arayuz bu bayragi okur, kullanicinin niyetini DEGIL.
   */
  screenAudioActive                         = false;
  private _screenAudioTrack: MediaStreamTrack | null = null;
  /** Akran -> paylasim sesi gondericisi. Cift ekleme ve sizinti korumasi. */
  private _screenAudioSenders = new Map<RTCPeerConnection, RTCRtpSender>();
  /** Screen video owns a separate sender: never hijack the camera sender. */
  private _screenVideoSenders = new Map<RTCPeerConnection, RTCRtpSender>();
  videoOn                                   = false;
  screenSharing                             = false;
  /** Invalidate display-media promises when the caller leaves or stops sharing. */
  private _screenGeneration                = 0;
  private _screenStartPending              = false;
  /** Cancel stale device permissions on voice exit or subsequent mic changes. */
  private _micChangeGeneration             = 0;
  /** Serialize sender updates, never the browser permission prompts. */
  private _micCommitQueue: Promise<void>    = Promise.resolve();
  /** P7 (MEDIA-11 LC-05): the microphone ended underneath the call. "Unmuted" must then mean "heard". */
  private _microphoneLost = false;
  private _micRestore: Promise<boolean> | null = null;
  private _muteRequested = false;
  private _microphoneNegotiationPending = false;
  /** Cancel stale camera permissions, independent of microphone and screen. */
  private _videoChangeGeneration             = 0;
  private _videoStartPending                 = false;
  /** Camera sender changes must serialize; permission prompts must not. */
  private _videoCommitQueue: Promise<void>   = Promise.resolve();
  /** Captures waiting for a sender/SDP commit are owned until committed. */
  private _pendingCameraTracks = new Set<MediaStreamTrack>();
  selectedMicId: string | null              = null;
  selectedCameraId: string | null           = null;
  selectedSpeakerId: string | null          = readSavedSpeakerDevice();

  /**
   * ════════════════════════════════════════════════════════════════════════
   * SES ISLEME — UC AYRI ANAHTAR (eskiden TEK anahtar)
   * ════════════════════════════════════════════════════════════════════════
   * KAPATILAN GERCEK KUSUR: kisitlar `echoCancellation: nsEnabled`,
   * `noiseSuppression: nsEnabled`, `autoGainControl: nsEnabled` seklindeydi —
   * UCU DE AYNI degiskene bagliydi. Yani kullanici GURULTU BASTIRMAYI
   * kapattiginda YANKI GIDERME de sessizce kapaniyordu. Bunlar farkli
   * islemcilerdir ve yankinin gurultu bastirmayla ilgisi yoktur.
   *
   * IKINCI KUSUR: Ayarlar -> Cihazlar ekraninda AYRI bir "Eko giderme"
   * anahtari VAR, kaydediliyor ve sunucuya yaziliyordu; ama canli ses
   * oturumuna HIC ULASMIYORDU (`voice:applyDeviceSettings` payload'dan
   * yalnizca `micDeviceId` okuyup gerisini atiyordu). Kullanicinin actigi
   * yankı gidermenin uygulandigina dair hicbir yol yoktu.
   *
   * VARSAYILAN: yankı giderme ACIK. Kullanici acikca kapatmadikca
   * kapanmaz — hoparlorle konusan iki kisi icin tek koruma budur.
   */
  echoCancellation                          = true;
  noiseSuppression                          = true;
  autoGainControl                           = true;
  channelBitrate                            = 64_000;
  peerStreams: Map<string, MediaStream>     = new Map();
  /** ICE may legally arrive before the peer/remote SDP because Socket.IO and
   * WebRTC signalling are asynchronous. Keep a bounded per-peer queue so a
   * valid candidate is not silently lost during that race. */
  private _pendingIce = new Map<string, RTCIceCandidateInit[]>();
  /** Remote stream ids are scoped to the exact peer connection, never socket id. */
  private _remoteMediaStreams = new WeakMap<RTCPeerConnection, { cameraId?: string; screenId?: string }>();

  private _localMediaStreams(): { cameraId?: string; screenId?: string } {
    // Announce the microphone/camera stream even before a new camera track is
    // added to it: camera capture renegotiates before committing that track.
    return {
      ...(this.localStream?.id ? { cameraId: this.localStream.id } : {}),
      ...(this.screenStream?.id ? { screenId: this.screenStream.id } : {}),
    };
  }

  /** A peer's asynchronous SDP work is valid only while it owns its socket id
   * in the active voice call. Closing/replacing a peer invalidates every
   * pending createOffer / setDescription / createAnswer continuation. */
  private _ownsSignalingPeer(socketId: string, pc: RTCPeerConnection): boolean {
    return this.peers.get(socketId) === pc && !!this.currentChannelId && this.socket.connected;
  }

  private _setRemoteMediaStreams(pc: RTCPeerConnection, raw: unknown): void {
    // Inbound Socket.IO data is untrusted; only bounded stream ids are used.
    const obj = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown> : {};
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0 && value.length <= 128;
    this._remoteMediaStreams.set(pc, {
      ...(valid(obj.cameraId) ? { cameraId: obj.cameraId } : {}),
      ...(valid(obj.screenId) ? { screenId: obj.screenId } : {}),
    });
  }


  private _abrIntervals: Map<RTCPeerConnection, ReturnType<typeof setInterval>> = new Map();
  private _peerDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private _iceRestartAttempts = new Map<string, number>();
  private _screenQuality: ScreenQuality                        = 'hd';
  private _mobileAudioOverride: Partial<MediaTrackConstraints> | false = false;
  private _socketHandlers: Array<[string, (...args: unknown[]) => void]> = [];
  private _sessionGeneration = 0;
  private _voiceJoinSeq = 0;

  constructor(socket: BridgeSocket) {
    this.socket = socket;
    this._bindSocketEvents();
  }

  // ── Device enumeration ────────────────────────────────────────────────────
  async getDevices(): Promise<{ microphones: MediaDeviceInfo[]; speakers: MediaDeviceInfo[]; cameras: MediaDeviceInfo[] }> {
    // Some browsers need microphone permission to reveal device labels. That
    // one-time permission probe must NEVER leave a live capture behind.
    let permissionProbe: MediaStream | null = null;
    try {
      try { permissionProbe = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch { /* Enumeration can still work without microphone permission. */ }
      finally {
        permissionProbe?.getTracks().forEach(track => track.stop());
      }
      const devices = await navigator.mediaDevices.enumerateDevices();
      return {
        microphones: devices.filter(d => d.kind === 'audioinput'),
        speakers: devices.filter(d => d.kind === 'audiooutput'),
        cameras: devices.filter(d => d.kind === 'videoinput'),
      };
    } catch (e) {
      log.warn('[WebRTC] getDevices error:', e);
      return { microphones: [], speakers: [], cameras: [] };
    }
  }

  /**
   * DÜZELTİLEN GERÇEK SORUN — DEPOLAMA ANAHTARI UYUŞMAZLIĞI.
   *
   * Ayarlar → Cihazlar sekmesi seçimi şu anahtarlarla yazıyor
   * (`settings/tabs/DevicesTab.svelte`):
   *     bridge:device:mic · bridge:device:camera · bridge:device:speaker
   * Burada ise ESKİ adlar okunuyordu:
   *     bridge-mic · bridge-camera · bridge-speaker
   *
   * Adlar hiç örtüşmediği için kaydedilen seçim ASLA yüklenmiyor,
   * `selectedMicId` null kalıyor ve görüşmeler daima VARSAYILAN cihazı
   * kullanıyordu: kullanıcı mikrofon seçiyor, kaydediliyor, hiçbir etkisi
   * olmuyordu. Ayarlar yüzeyi ulaşılabilir ve üretim paketinde olduğu için
   * bu CANLI bir işlev hatasıydı.
   *
   * Kanonik anahtarlar önce okunur; eski anahtarlar geriye dönük uyumluluk
   * için yedek olarak kalır (daha önce ayar yapmış kullanıcılar kaybetmesin).
   */
  loadSavedDevices(): void {
    const read = (canonical: string, legacy: string): string | null =>
      localStorage.getItem(canonical) || localStorage.getItem(legacy);

    const mic     = read('bridge:device:mic',     'bridge-mic');
    const camera  = read('bridge:device:camera',  'bridge-camera');
    if (mic)     this.selectedMicId     = mic;
    if (camera)  this.selectedCameraId  = camera;
    this.selectedSpeakerId = readSavedSpeakerDevice();

    // Ayarlar -> Cihazlar ile AYNI anahtarlar. Yalnizca acik 'false' kapatir;
    // eksik/bozuk deger guvenli tarafa (ACIK) duser.
    this.echoCancellation = localStorage.getItem('bridge:device:echo')  !== 'false';
    this.noiseSuppression = localStorage.getItem('bridge:device:noise') !== 'false';
    this.autoGainControl  = localStorage.getItem('bridge:device:gain')  !== 'false';
  }

  setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    document.querySelectorAll<HTMLMediaElement>('.remote-audio').forEach(el => { el.muted = deafened; });
    if (deafened && (!this.muted || this._micRestore)) this.setMuted(true);
    this._broadcastState();
  }

  private _onSocket(event: string, handler: (...args: unknown[]) => void): void {
    this._socketHandlers.push([event, handler]);
    this.socket.on(event, handler);
  }

  private _bindSocketEvents(): void {
    this._onSocket('voice:existing-peers', async (rawPeers: unknown) => {
      const peers = rawPeers as PeerInfo[];
      for (const peer of peers) await this._createOffer(peer.socketId, peer);
      const e2e = voiceE2E();
      if (peers.length > 0 && e2e) {
        e2e.initVoiceE2E(this.currentChannelId, peers)
          .then(ok => { if (ok) e2e.renderVoiceE2EBadge(); });
      }
    });

    this._onSocket('voice:peer-joined', (rawPeer: unknown) => {
      app()?.renderVoicePeer(rawPeer as PeerInfo, false);
    });

    this._onSocket('voice:peer-left', (raw: unknown) => {
      const { socketId } = raw as { socketId: string };
      this._removePeer(socketId);
      app()?.removeVoicePeer(socketId);
    });

    this._onSocket('webrtc:offer', async (raw: unknown) => {
      const { fromSocketId, offer, mediaStreams, channelId } = raw as { fromSocketId: string; offer: RTCSessionDescriptionInit; mediaStreams?: unknown; channelId?: unknown };
      // A delayed offer from a previous room must not create a connection in
      // the current voice room. The field is optional for older servers.
      if (channelId !== undefined && channelId !== this.currentChannelId) return;
      await this._handleOffer(fromSocketId, offer, mediaStreams);
    });

    this._onSocket('webrtc:answer', async (raw: unknown) => {
      const { fromSocketId, answer, mediaStreams, channelId } = raw as { fromSocketId?: unknown; answer?: unknown; mediaStreams?: unknown; channelId?: unknown };
      if (channelId !== undefined && channelId !== this.currentChannelId) return;
      if (typeof fromSocketId !== 'string' || !fromSocketId || !answer || typeof answer !== 'object') return;
      const pc = this.peers.get(fromSocketId);
      if (pc && this._ownsSignalingPeer(fromSocketId, pc) && pc.signalingState !== 'stable') {
        try {
          this._setRemoteMediaStreams(pc, mediaStreams);
          await pc.setRemoteDescription(new RTCSessionDescription(answer as RTCSessionDescriptionInit));
          if (!this._ownsSignalingPeer(fromSocketId, pc)) return;
          await this._flushPendingIce(fromSocketId, pc);
        } catch (err) { log.warn('[WebRTC] Answer apply error:', err); }
      }
    });

    this._onSocket('webrtc:ice-candidate', async (raw: unknown) => {
      const { fromSocketId, candidate, channelId } = raw as { fromSocketId?: unknown; candidate?: unknown; channelId?: unknown };
      if (channelId !== undefined && channelId !== this.currentChannelId) return;
      if (typeof fromSocketId !== 'string' || !fromSocketId || !candidate || typeof candidate !== 'object') return;
      // Socket.IO can deliver an already-buffered event after leave/disconnect.
      // Do not leave ICE queued for an unrelated future voice session.
      if (!this.currentChannelId || !this.socket.connected) return;
      const candidateInit = candidate as RTCIceCandidateInit;
      const pc = this.peers.get(fromSocketId);
      if (!pc || !pc.remoteDescription) {
        const pending = this._pendingIce.get(fromSocketId) ?? [];
        if (pending.length < 128) pending.push(candidateInit);
        this._pendingIce.set(fromSocketId, pending);
        return;
      }
      try { await pc.addIceCandidate(new RTCIceCandidate(candidateInit)); }
      catch (err) { log.warn('[WebRTC] ICE candidate rejected:', err); }
    });

    this._onSocket('voice:peer-state', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const { socketId, channelId, ...state } = raw as { socketId?: unknown; channelId?: unknown } & PeerState;
      // Old Socket.IO deliveries must not repaint the new room. Omitted
      // channelId remains accepted from older Bridge servers.
      if (!this.currentChannelId || (channelId !== undefined && channelId !== this.currentChannelId)) return;
      if (typeof socketId !== 'string' || !socketId) return;
      app()?.updatePeerState(socketId, state);
    });

    // Faz K2 — sunucu (voice.ts:218) konusma sinyalini yalniz GERCEK odaya
    // yayar. Istemcide karsiligi yoktu; katilimci kartlari bu yuzden hicbir
    // zaman konusma durumu gostermiyordu.
    this._onSocket('voice:activity', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const { socketId, speaking, channelId } = raw as { socketId?: unknown; speaking?: unknown; channelId?: unknown };
      if (!this.currentChannelId || (channelId !== undefined && channelId !== this.currentChannelId)) return;
      if (typeof socketId !== 'string' || !socketId) return;
      app()?.updatePeerSpeaking?.(socketId, speaking === true);
    });

    // Socket.IO transient reconnects reuse this same socket object, but the
    // server removes voice-room membership on every disconnect.  Keeping the
    // old local stream/channel here would make `isInVoice()` lie and would
    // suppress a later user-initiated join of the same channel.
    this._onSocket('disconnect', () => {
      if (!this.currentChannelId && !this.localStream && this.peers.size === 0) return;
      this._cleanupVoiceState();
      document.dispatchEvent(new CustomEvent('bridge:voice-left', {
        detail: { reason: 'socket-disconnect' },
      }));
    });

    // The server evicted this voice session (access revoked, or the channel
    // expired). It has already dropped the room and refuses further signaling,
    // but P2P media flows directly between peers: only this client can close
    // its peer connections and release the microphone. Same contract as the
    // SFU engine (webrtc-sfu.ts).
    this._onSocket('voice:evicted', (raw: unknown) => {
      const { channelId } = (raw ?? {}) as { channelId?: unknown };
      if (!this.currentChannelId || channelId !== this.currentChannelId) return;
      this._cleanupVoiceState();
      document.dispatchEvent(new CustomEvent('bridge:voice-left', { detail: { reason: 'evicted' } }));
      toast(t('rtc_voice_evicted', 'Bu ses kanalına erişimin kaldırıldı.'), 'warning');
    });
  }

  private _nextVoiceJoinRequestId(): string {
    this._voiceJoinSeq = (this._voiceJoinSeq + 1) % 1_000_000_000;
    return `voice-join:${this._sessionGeneration}:${this._voiceJoinSeq}`;
  }

  private _waitForVoiceJoinAck(channelId: string, requestId: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        this.socket.off('voice:joined', onJoined as (...args: unknown[]) => void);
        this.socket.off('voice:join-rejected', onRejected as (...args: unknown[]) => void);
        this.socket.off('voice:full', onFull as (...args: unknown[]) => void);
        this.socket.off('disconnect', onDisconnect as (...args: unknown[]) => void);
      };
      const matches = (raw: unknown): boolean => {
        const data = raw as { channelId?: unknown; requestId?: unknown };
        if (data.channelId !== channelId) return false;
        // Legacy `voice:full` did not carry a request id. Accept it only for
        // this channel; modern events are request-correlated.
        return typeof data.requestId !== 'string' || data.requestId === requestId;
      };
      const onJoined = (raw: unknown): void => {
        if (!matches(raw)) return;
        cleanup();
        resolve();
      };
      const rejectWith = (name: string, max?: number): void => {
        cleanup();
        const error = new Error('Voice join rejected') as Error & { max?: number };
        error.name = name;
        if (typeof max === 'number' && Number.isFinite(max)) error.max = max;
        reject(error);
      };
      const onRejected = (raw: unknown): void => {
        if (!matches(raw)) return;
        const data = raw as { code?: unknown; max?: unknown };
        if (data.code === 'FULL') {
          rejectWith('VoiceChannelFullError', typeof data.max === 'number' ? data.max : undefined);
          return;
        }
        rejectWith(data.code === 'FORBIDDEN' ? 'VoiceJoinForbiddenError' : 'VoiceJoinUnavailableError');
      };
      const onFull = (raw: unknown): void => {
        if (!matches(raw)) return;
        const data = raw as { max?: unknown };
        rejectWith('VoiceChannelFullError', typeof data.max === 'number' ? data.max : undefined);
      };
      const onDisconnect = (): void => rejectWith('AbortError');

      this.socket.on('voice:joined', onJoined as (...args: unknown[]) => void);
      this.socket.on('voice:join-rejected', onRejected as (...args: unknown[]) => void);
      this.socket.on('voice:full', onFull as (...args: unknown[]) => void);
      this.socket.on('disconnect', onDisconnect as (...args: unknown[]) => void);
      timer = setTimeout(() => rejectWith('VoiceJoinUnavailableError'), VOICE_JOIN_ACK_TIMEOUT_MS);
    });
  }

  async joinVoice(channelId: string, serverId: string): Promise<void> {
    // First peer creation must not race the authenticated ICE policy fetch.
    // In particular, FORCE_TURN may be a privacy requirement; using the static
    // STUN fallback merely because the user clicked quickly would violate it.
    await iceConfigReady;
    // Both ChannelStage and the engine enforce idempotency: callers outside the
    // stage router must not acquire a second microphone stream or emit a second
    // join for the active channel.
    if (this.currentChannelId === channelId) return;
    if (this.currentChannelId) this.leaveVoice();
    if (!this.socket.connected) {
      const error = new Error('Voice join cancelled: socket disconnected');
      error.name = 'AbortError';
      throw error;
    }

    const generation = ++this._sessionGeneration;
    this.currentChannelId = channelId;
    this.currentServerId  = serverId;
    this.channelBitrate   = 64_000;

    const channels = _getServerChannels as Array<{ _id: string; bitrate?: number }> | null;
    if (channels) {
      const ch = channels.find(c => c._id === channelId);
      if (ch?.bitrate) this.channelBitrate = ch.bitrate;
    }

    try {
      const nsModule  = ns();
      const mobileOverride = typeof this._mobileAudioOverride === 'object' ? this._mobileAudioOverride : {};
      const baseConstraints: MediaTrackConstraints = {
        ...this.audioProcessingConstraints(), ...mobileOverride,
      };
      const audioConstraints = this.selectedMicId
        ? { deviceId: { exact: this.selectedMicId }, ...baseConstraints }
        : baseConstraints;

      const rawStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      const stream = nsModule ? await nsModule.process(rawStream) : rawStream;
      // A disconnect/leave may happen while the permission prompt is open.
      // Never resurrect that cancelled session or queue a stale voice:join for
      // Socket.IO to send after reconnect.
      if (generation !== this._sessionGeneration || this.currentChannelId !== channelId || !this.socket.connected) {
        stream.getTracks().forEach(track => track.stop());
        const error = new Error('Voice join cancelled');
        error.name = 'AbortError';
        throw error;
      }
      this.localStream = stream;
      this._microphoneLost = false;
      for (const track of stream.getAudioTracks()) this._watchMicrophoneTrack(stream, track);
    } catch (err) {
      if (generation !== this._sessionGeneration || this.currentChannelId !== channelId || !this.socket.connected) {
        if (generation === this._sessionGeneration && this.currentChannelId === channelId) this._cleanupVoiceState();
        throw err;
      }
      // Mikrofon alınamadı → sessize alınmış olarak yine katılınır (kullanıcı
      // dinleyebilir). Hata TÜRÜNE göre güvenli, teknik olmayan mesaj gösterilir;
      // stack/SDP/cihaz iç bilgisi ASLA kullanıcıya basılmaz.
      this.localStream = new MediaStream();
      toast(micErrorMessage(err), 'error');
    }

    const requestId = this._nextVoiceJoinRequestId();
    const admitted = this._waitForVoiceJoinAck(channelId, requestId);
    this.socket.emit('voice:join', { channelId, serverId, requestId });
    try {
      await admitted;
    } catch (err) {
      // The microphone/optimistic local state is not proof of server room
      // membership. Roll it back whenever authoritative admission fails.
      if (generation === this._sessionGeneration && this.currentChannelId === channelId) this._cleanupVoiceState();
      throw err;
    }
    if (generation !== this._sessionGeneration || this.currentChannelId !== channelId || !this.socket.connected) {
      if (generation === this._sessionGeneration && this.currentChannelId === channelId) this._cleanupVoiceState();
      return;
    }
    vauiMod()?.init(this.socket);
    if (this.localStream) startVAD()?.(this.localStream, channelId);
  }

  leaveVoice(): void {
    if (!this.currentChannelId) return;
    this.socket.emit('voice:leave', { channelId: this.currentChannelId, serverId: this.currentServerId });
    this._cleanupVoiceState();
  }

  /** Local-only cleanup shared by explicit leave, disconnect and replacement. */
  private _cleanupVoiceState(): void {
    this._sessionGeneration += 1;
    clearVoicePanelBuffer();   // nothing from this call may be handed to the panel later
    this._microphoneLost = false;   // a lost-mic state never leaks into the next call
    this._micRestore = null;
    this._muteRequested = false;
    this._microphoneNegotiationPending = false;
    this._micChangeGeneration += 1;
    this._videoChangeGeneration += 1;
    this._videoStartPending = false;
    for (const track of this._pendingCameraTracks) track.stop();
    this._pendingCameraTracks.clear();
    // Leaving a call must invalidate a still-pending browser capture prompt.
    // A late getDisplayMedia() result must never publish to the next call.
    this._screenGeneration += 1;
    this._screenStartPending = false;
    const exitingScreenAudio = this._screenAudioTrack;
    exitingScreenAudio?.stop();
    this._screenAudioTrack = null;
    this._screenAudioSenders.clear(); // all peer connections are closed below
    this._screenVideoSenders.clear();
    this.screenAudioActive = false;
    for (const timer of this._peerDisconnectTimers.values()) clearTimeout(timer);
    this._peerDisconnectTimers.clear();
    this._iceRestartAttempts.clear();
    // Retire ownership before close(): a browser/test implementation can
    // synchronously fire `closed`, which would otherwise re-enter _removePeer
    // and close the same RTCPeerConnection twice.
    const retiringPeers = [...this.peers.values()];
    this.peers.clear();
    for (const pc of retiringPeers) {
      this.stopAdaptiveBitrate(pc);
      pc.close();
    }
    this.peerStreams.clear();
    this._pendingIce.clear();
    this.localStream?.getTracks().forEach(t => t.stop());
    this.localStream = null;
    this.screenStream?.getTracks().forEach(t => { if (t !== exitingScreenAudio) t.stop(); });
    this.screenStream     = null;
    this.currentChannelId = null;
    this.currentServerId  = null;
    this.muted            = false;
    this.deafened         = false;
    this.videoOn          = false;
    this.screenSharing    = false;
    stopVAD()?.();
  }

  /** Detach only this RTC owner's listeners before swapping socket objects. */
  destroy(): void {
    const hadVoiceState = Boolean(this.currentChannelId || this.localStream || this.peers.size);
    this._cleanupVoiceState();
    for (const [event, handler] of this._socketHandlers) this.socket.off(event, handler);
    this._socketHandlers = [];
    if (hadVoiceState) {
      document.dispatchEvent(new CustomEvent('bridge:voice-left', {
        detail: { reason: 'socket-replaced' },
      }));
    }
  }

  setMuted(muted: boolean): void {
    this._muteRequested = muted;
    if (!muted && this._microphoneUnavailable()) {
      // P7 (MEDIA-11 LC-05): never broadcast "unmuted" while nothing can be heard. Re-capture and attach
      // to every peer first (the fenced `_captureAndReplaceMic` path); report the state only after that.
      if (!this.muted) { this.muted = true; this._broadcastState(); }
      void this._restoreMicrophone();
      return;
    }
    this.muted = muted;
    this.localStream?.getAudioTracks().forEach(t => { t.enabled = !muted; });
    this._broadcastState();
  }

  /** In a call, nothing can currently be heard: the microphone was lost, has ended, or never existed. */
  private _microphoneUnavailable(): boolean {
    if (!this.currentChannelId) return false;
    if (!this.localStream) return true;
    const live = this.localStream.getAudioTracks().find(track => track.readyState !== 'ended');
    return this._microphoneLost || !live;
  }

  /** A device loss fires 'ended' (our own `stop()` does not): report it honestly instead of going silent. */
  private _watchMicrophoneTrack(stream: MediaStream, track: MediaStreamTrack): void {
    const onEnded = (): void => {
      if (this.localStream === stream && stream.getAudioTracks().includes(track)) this._onMicrophoneLost();
    };
    if (typeof track.addEventListener === 'function') track.addEventListener('ended', onEnded, { once: true });
    else (track as unknown as { onended: (() => void) | null }).onended = onEnded;
  }

  /**
   * The microphone ended underneath the call (device unplugged, permission revoked). Before this the P2P
   * engine did nothing: peers stopped hearing the user while every UI still showed "unmuted".
   */
  private _onMicrophoneLost(): void {
    if (!this.currentChannelId || this._microphoneLost) return;
    this._microphoneLost = true;
    this._muteRequested = true;
    this.muted = true;
    toast(t('rtc_mic_lost', 'Mikrofon bağlantısı kesildi — sesin iletilmiyor.'), 'error');
    this._broadcastState();
  }

  /** Re-capture, attach to every peer, then report "unmuted". Single-flight; failure keeps the user muted. */
  private _restoreMicrophone(): Promise<boolean> {
    if (this._micRestore) return this._micRestore;
    const generation = this._sessionGeneration;
    const run = async (): Promise<boolean> => {
      try {
        const fresh = await this._captureAndReplaceMic(this.selectedMicId
          ? { deviceId: { exact: this.selectedMicId }, ...this.audioProcessingConstraints() }
          : this.audioProcessingConstraints());
        if (!fresh || generation !== this._sessionGeneration) return false;   // left, superseded or disconnected
        // Joined without a microphone: peers have no audio sender to replace — add one and renegotiate.
        for (const pc of this.peers.values()) {
          if (!pc.getSenders().some(sender => sender.track === fresh)) {
            pc.addTrack(fresh, this.localStream!);
            this._microphoneNegotiationPending = true;
          }
        }
        if (this._microphoneNegotiationPending) await this._renegotiateAll(true);
        if (generation !== this._sessionGeneration) return false;
        this._microphoneNegotiationPending = false;
        if (fresh.readyState === 'ended') throw new Error('Microphone capture ended');
        fresh.enabled = !this._muteRequested && !this.deafened;
        this._microphoneLost = false;
        this.muted = !fresh.enabled;
        this._broadcastState();
        return true;
      } catch (err) {
        if (generation === this._sessionGeneration && this.currentChannelId) {
          this._microphoneLost = true;
          this.muted = true;
          this.localStream?.getAudioTracks().forEach(track => { track.enabled = false; });
          toast(micErrorMessage(err), 'error');
          this._broadcastState();
        }
        return false;
      }
    };
    const job = run().finally(() => { if (this._micRestore === job) this._micRestore = null; });
    this._micRestore = job;
    return job;
  }

  /**
   * Change the camera without publishing a late permission result or leaving
   * an old camera alive after a partially failed peer migration. Screen video
   * is a separate sender and must never be mistaken for this camera sender.
   */
  private async _captureAndReplaceCamera(
    videoConstraints: MediaTrackConstraints | true, replacingActiveCamera: boolean,
  ): Promise<boolean> {
    const generation = ++this._videoChangeGeneration;
    const voiceGeneration = this._sessionGeneration;
    const originalStream = this.localStream;
    const channelId = this.currentChannelId;
    if (!originalStream || !channelId || !this.socket.connected) return false;

    let captured: MediaStream | null = null;
    let freshTrack: MediaStreamTrack | null = null;
    let committed = false;
    const current = (): boolean => this._videoChangeGeneration === generation &&
      this._sessionGeneration === voiceGeneration && this.currentChannelId === channelId &&
      this.localStream === originalStream && this.socket.connected &&
      this.videoOn === replacingActiveCamera;

    try {
      captured = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
      if (!current()) return false;
      freshTrack = captured.getVideoTracks()[0] ?? null;
      if (!freshTrack) throw new Error('Camera capture returned no video track');
      this._pendingCameraTracks.add(freshTrack);
      // An unexpected secondary track is never part of the authorized camera.
      for (const track of captured.getTracks()) {
        if (track !== freshTrack) track.stop();
      }

      const priorCommit = this._videoCommitQueue;
      let releaseCommit!: () => void;
      this._videoCommitQueue = new Promise<void>(resolve => { releaseCommit = resolve; });
      await priorCommit;
      try {
        if (!current()) return false;
        const previousCameraTracks = originalStream.getVideoTracks();
        type CameraChange = { pc: RTCPeerConnection; sender: RTCRtpSender;
          oldTrack: MediaStreamTrack | null; added: boolean };
        const changes: CameraChange[] = [];
        const restore = async (): Promise<void> => {
          // Disconnect/leave already closed the peers. Otherwise undo every
          // sender update before disposing of this cancelled capture.
          if (voiceGeneration !== this._sessionGeneration || this.localStream !== originalStream) return;
          for (const { pc, sender, oldTrack, added } of changes.reverse()) {
            try {
              if (added) pc.removeTrack(sender);
              else await sender.replaceTrack(oldTrack);
            } catch (error) { log.warn('[WebRTC] Camera rollback failed:', error); }
          }
        };
        try {
          for (const pc of this.peers.values()) {
            if (!current()) { await restore(); return false; }
            const sender = pc.getSenders().find(s => s.track != null && previousCameraTracks.includes(s.track));
            if (sender) {
              // Record BEFORE the await: a rejected replacement may have
              // already changed sender.track in a browser or test fake.
              changes.push({ pc, sender, oldTrack: sender.track, added: false });
              await sender.replaceTrack(freshTrack);
            } else {
              const added = pc.addTrack(freshTrack, originalStream);
              changes.push({ pc, sender: added, oldTrack: null, added: true });
            }
          }
          if (!current()) { await restore(); return false; }
          await this._renegotiateAll();
          if (!current()) { await restore(); return false; }
        } catch (err) {
          await restore();
          throw err;
        }

        originalStream.addTrack(freshTrack);
        for (const oldTrack of previousCameraTracks) {
          originalStream.removeTrack(oldTrack);
          oldTrack.stop();
        }
        this.videoOn = true;
        this._broadcastState();
        committed = true;
        return true;
      } finally {
        releaseCommit();
      }
    } finally {
      if (freshTrack) this._pendingCameraTracks.delete(freshTrack);
      if (!committed && captured) {
        for (const track of new Set(captured.getTracks())) {
          try { track.stop(); } catch { /* already disposed */ }
        }
      }
    }
  }

  async enableVideo(enable: boolean): Promise<boolean> {
    if (enable) {
      if (this.videoOn) return true;
      if (this._videoStartPending) return false;
      if (!this.currentChannelId || !this.localStream || !this.socket.connected) return false;
      this._videoStartPending = true;
      const startedAt = this._videoChangeGeneration;
      try {
        const vq = videoQuality()?.getConstraints() ?? {};
        const baseConstraints = this.selectedCameraId
          ? { deviceId: { exact: this.selectedCameraId }, ...vq } : { ...vq };
        const videoConstraints = Object.keys(baseConstraints).length ? baseConstraints : true;
        return await this._captureAndReplaceCamera(videoConstraints, false);
      } catch (err) {
        log.warn('[WebRTC] Camera enable failed:', err);
        toast(t('rtc_camera_permission_denied', 'Kamera izni verilmedi.'), 'error');
        return false;
      } finally {
        // A later camera request may be pending; an older one cannot clear it.
        if (this._videoChangeGeneration === startedAt + 1) this._videoStartPending = false;
      }
    }

    // Revocation is immediate even if a camera capture or sender commit is
    // still pending: newly acquired tracks are stopped by the generation gate.
    const generation = ++this._videoChangeGeneration;
    this._videoStartPending = false;
    for (const track of this._pendingCameraTracks) track.stop();
    const stream = this.localStream;
    const previousTracks = stream?.getVideoTracks() ?? [];
    for (const track of previousTracks) { track.stop(); stream?.removeTrack(track); }
    this.videoOn = false;
    this._broadcastState();

    // Detach only the camera sender; preserve a simultaneous display sender.
    await this._videoCommitQueue;
    if (generation !== this._videoChangeGeneration || this.localStream !== stream) return true;
    try {
      for (const pc of this.peers.values()) {
        const sender = pc.getSenders().find(s => s.track != null && previousTracks.includes(s.track));
        if (sender) await sender.replaceTrack(null);
      }
      await this._renegotiateAll();
    } catch (err) { log.warn('[WebRTC] Camera disable negotiation failed:', err); }
    return true;
  }

  /**
   * @param includeAudio VARSAYILAN: false.
   *
   * Sistem sesi YAKALANIP ATILIYORDU: bu fonksiyon yalnizca
   * `getVideoTracks()[0]` kullanir, ses track'i hicbir eslesmeye/producer'a
   * eklenmez. `true` varsayilani, her paylasimda kullaniciya gereksiz bir
   * sistem sesi izni sorduruyor ve paylasim boyunca kullanilmayan canli bir
   * yakalama tutuyordu.
   *
   * NOT: bu ayni zamanda "uzak konusmacinin sesi hoparlorden cikip sistem
   * sesi olarak geri gonderiliyor" turu bir DIJITAL YANKI yolunun Bridge'de
   * BULUNMADIGINI da gosterir — ses hicbir zaman iletilmiyor.
   */
  async startScreenShare(quality: ScreenQuality = '1080p60', includeAudio = false): Promise<boolean> {
    // Starting a capture is not successful until its negotiation has settled.
    // Do not advertise an in-flight start as a completed sharing session.
    if (this._screenStartPending) return false;
    if (this.screenSharing) return true;
    if (!this.currentChannelId || !this.socket.connected) return false;
    const generation = ++this._screenGeneration;
    const voiceGeneration = this._sessionGeneration;
    this._screenStartPending = true;
    const preset = SCREEN_PRESETS[quality] ?? SCREEN_PRESETS['1080p60'];
    let captured: MediaStream | null = null;
    let claimed = false;
    try {
      // D10-18-02: Bridge Studio may have offered its own program for this share (core/media/screen-source.ts).
      captured = await acquireScreen({
        video: preset as MediaTrackConstraints,
        audio: includeAudio
          ? { echoCancellation: false, noiseSuppression: false, sampleRate: 48000 } as MediaTrackConstraints
          : false,
      });
      if (generation !== this._screenGeneration || voiceGeneration !== this._sessionGeneration) {
        // The host left, disconnected, or cancelled before the permission
        // dialog completed. Never claim ownership of a late capture.
        captured.getTracks().forEach(track => track.stop());
        return false;
      }
      const screenTrack = captured.getVideoTracks()[0];
      if (!screenTrack) throw new Error('Screen capture returned no video track');
      // Stop any unrequested/extra capture tracks rather than leaving hidden
      // devices active outside this session's explicit choice.
      for (const track of captured.getTracks()) {
        if (track !== screenTrack && (!includeAudio || track !== captured.getAudioTracks()[0])) track.stop();
      }
      this.screenStream = captured;
      claimed = true;
      this._screenQuality = quality;
      // An ended callback from an OLD track must not stop a newer share.
      screenTrack.onended = () => { if (this.screenStream === captured) this.stopScreenShare(); };

      // System audio is opt-in and active only when the browser supplied a
      // real track. Never replace the microphone sender with display audio.
      this._screenAudioTrack = includeAudio ? (captured.getAudioTracks()[0] ?? null) : null;
      this.screenAudioActive = Boolean(this._screenAudioTrack);
      if (this._screenAudioTrack) {
        const audioTrack = this._screenAudioTrack;
        audioTrack.onended = () => {
          if (this._screenAudioTrack === audioTrack) this._detachScreenAudio();
        };
      }

      for (const pc of this.peers.values()) {
        if (generation !== this._screenGeneration || voiceGeneration !== this._sessionGeneration) return false;
        const sender = this._attachScreenVideoTo(pc);
        if (!sender) throw new Error('Screen video sender could not be added');
        // The encoding policy is applied only to the *screen* sender; mutating
        // the camera's RTP parameters could break camera continuity.
        const params = sender.getParameters?.();
        if (params?.encodings?.length) {
          params.encodings[0].maxBitrate = SCREEN_BITRATES[quality] ?? 3_000_000;
          params.encodings[0].maxFramerate = SCREEN_FPS[quality] ?? 30;
          try { await sender.setParameters?.(params); } catch { /* non-fatal */ }
        }
        if (generation !== this._screenGeneration || voiceGeneration !== this._sessionGeneration) return false;
        this._attachScreenAudioTo(pc);
      }
      // Added tracks require renegotiation; publish UI/state only after the
      // same live capture still owns the completed local negotiation.
      await this._renegotiateAll();
      if (generation !== this._screenGeneration || voiceGeneration !== this._sessionGeneration || this.screenStream !== captured) {
        return false;
      }
      this.screenSharing = true;
      this._broadcastState();
      return true;
    } catch {
      const stillOwnsCapture = captured !== null && this.screenStream === captured;
      const stillCurrent = generation === this._screenGeneration;
      if (stillOwnsCapture && stillCurrent) this.stopScreenShare();
      // If a previously claimed stream was superseded, stop/leave already
      // disposed it. Double-stopping is unnecessary and can hit ended hooks.
      else if (!claimed) captured?.getTracks().forEach(track => track.stop());
      if (stillCurrent) toast(t('rtc_share_cancel2', 'Ekran paylaşımı iptal edildi.'), 'error');
      return false;
    } finally {
      if (generation === this._screenGeneration) this._screenStartPending = false;
    }
  }

  /**
   * Paylasim sesini TEK bir akrana baglar.
   *
   * AYRI bir transceiver kullanilir; mikrofon gondericisine DOKUNULMAZ.
   * Mikrofonun yerine sistem sesi koymak (ya da ikisini karistirmak) hem
   * sagirlastirma anlamini hem de "kim konusuyor" bilgisini bozardi.
   */
  private _attachScreenAudioTo(pc: RTCPeerConnection): void {
    if (!this._screenAudioTrack || !this.screenStream) return;
    if (this._screenAudioSenders.has(pc)) return;          // cift ekleme YOK
    try {
      const sender = pc.addTrack(this._screenAudioTrack, this.screenStream);
      this._screenAudioSenders.set(pc, sender);
    } catch { /* akran kapaniyor olabilir — olumcul degil */ }
  }

  /** One dedicated sender per peer, distinct from the local camera sender. */
  private _attachScreenVideoTo(pc: RTCPeerConnection): RTCRtpSender | null {
    const track = this.screenStream?.getVideoTracks()[0];
    if (!track || !this.screenStream) return null;
    const existing = this._screenVideoSenders.get(pc);
    if (existing) return existing;
    const sender = pc.addTrack(track, this.screenStream);
    this._screenVideoSenders.set(pc, sender);
    return sender;
  }

  /** Remove only senders belonging to the display stream. */
  private _detachScreenVideo(): void {
    for (const [pc, sender] of this._screenVideoSenders) {
      try { pc.removeTrack(sender); }
      catch (error) { log.warn('[WebRTC] Screen video detach failed:', error); }
    }
    this._screenVideoSenders.clear();
  }

  /** Yalnizca paylasim sesini kaldirir; video paylasimi surer. */
  private _detachScreenAudio(renegotiate = true): void {
    for (const [pc, sender] of this._screenAudioSenders) {
      try { pc.removeTrack(sender); } catch { /* akran kapali olabilir */ }
    }
    this._screenAudioSenders.clear();
    try { this._screenAudioTrack?.stop(); } catch { /* zaten durmus */ }
    this._screenAudioTrack = null;
    this.screenAudioActive = false;
    if (renegotiate) {
      void this._renegotiateAll().catch(err => log.warn('[WebRTC] Screen audio removal negotiation failed:', err));
    }
    this._broadcastState();
  }

  stopScreenShare(): void {
    this._screenGeneration += 1;
    this._screenStartPending = false;
    const wasActive = Boolean(this.screenStream || this.screenSharing ||
      this._screenAudioSenders.size || this._screenVideoSenders.size);
    // Remove only display-owned senders, leaving the camera and microphone
    // untouched. Audio and video removals share one renegotiation.
    const removedAudio = this._screenAudioTrack;
    this._detachScreenAudio(false);
    this._detachScreenVideo();
    this.screenStream?.getTracks().forEach(t => { if (t !== removedAudio) t.stop(); });
    this.screenStream  = null;
    this.screenSharing = false;
    this._broadcastState();
    if (wasActive) {
      void this._renegotiateAll().catch(err => log.warn('[WebRTC] Screen stop negotiation failed:', err));
    }
  }

  async setChannelBitrate(bitrate: number): Promise<void> {
    this.channelBitrate = bitrate;
    for (const pc of this.peers.values()) {
      const sender = pc.getSenders().find(s => s.track?.kind === 'audio');
      if (!sender) continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings?.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = bitrate;
        await sender.setParameters(params);
      } catch { /* non-fatal */ }
    }
  }

  /**
   * Ses isleme kisitlari — TEK KAYNAK.
   *
   * `getUserMedia` cagiran her yol bunu kullanir; boylece "ses kanalina
   * katilma" ve "mikrofon degistirme" yollari birbirinden AYRILAMAZ. Onceden
   * iki ayri yerde elle yaziliyordu ve ikisi de ayni tek-anahtar kusurunu
   * tasiyordu.
   */
  audioProcessingConstraints(): MediaTrackConstraints {
    return {
      echoCancellation: this.echoCancellation,
      noiseSuppression: this.noiseSuppression,
      autoGainControl:  this.autoGainControl,
      sampleRate:       48000,
      ...captureOf(readProfile()),
    };
  }

  /**
   * Permission prompts can resolve in any order and even after voice leave.
   * Capture concurrently but commit only the newest, still-authorized track.
   * Keep the OLD microphone alive until all sender replacements succeed.
   */
  private async _captureAndReplaceMic(audioConstraints: MediaTrackConstraints): Promise<MediaStreamTrack | null> {
    const changeGeneration = ++this._micChangeGeneration;
    const voiceGeneration = this._sessionGeneration;
    const originalStream = this.localStream;
    const originalChannel = this.currentChannelId;
    if (!originalStream || !originalChannel) return null;

    let raw: MediaStream | null = null;
    let processed: MediaStream | null = null;
    let committed = false;
    const stopCaptured = (): void => {
      // The processed stream can share its track with the raw stream.
      const tracks = new Set<MediaStreamTrack>([
        ...(raw?.getTracks() ?? []), ...(processed?.getTracks() ?? []),
      ]);
      for (const track of tracks) { try { track.stop(); } catch { /* already closed */ } }
    };
    const current = (): boolean => changeGeneration === this._micChangeGeneration &&
      voiceGeneration === this._sessionGeneration && this.currentChannelId === originalChannel &&
      this.localStream === originalStream && this.socket.connected;

    try {
      raw = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      if (!current()) return null;
      processed = ns() ? await ns()!.process(raw) : raw;
      if (!current()) return null;
      const freshTrack = processed.getAudioTracks()[0];
      if (!freshTrack || freshTrack.readyState === 'ended') throw new Error('Microphone capture returned no live audio track');
      // Capture defaults to enabled. Keep the replacement silent until the
      // requested mute state is committed after all sender updates.
      freshTrack.enabled = !this.muted;

      // Queue only the sender/stream commit, not the permission prompt. A
      // slow old permission must not block a more recent user selection.
      const previousCommit = this._micCommitQueue;
      let releaseCommit!: () => void;
      this._micCommitQueue = new Promise<void>(resolve => { releaseCommit = resolve; });
      await previousCommit;
      try {
        if (!current()) return null;
        const oldTracks = originalStream.getAudioTracks();
        const swapped: Array<{ sender: RTCRtpSender; oldTrack: MediaStreamTrack }> = [];
        const restoreSwapped = async (): Promise<void> => {
          // If voice has left, the peers are already closed. Otherwise restore
          // the still-active original track even if a newer change superseded
          // this one; the newer commit is queued behind our cleanup.
          if (voiceGeneration !== this._sessionGeneration || this.localStream !== originalStream) return;
          for (const { sender, oldTrack } of swapped.reverse()) {
            try { await sender.replaceTrack(oldTrack); }
            catch (rollbackError) { log.warn('[WebRTC] Microphone rollback failed:', rollbackError); }
          }
        };
        try {
          for (const pc of this.peers.values()) {
            if (!current()) { await restoreSwapped(); return null; }
            // Never modify the separate screen-audio sender.
            const sender = pc.getSenders().find(s => s.track != null && oldTracks.includes(s.track));
            if (sender) {
              const oldTrack = sender.track!;
              // A sender may mutate its track before an asynchronous rejection.
              // Record the attempted replacement *before* awaiting it so the
              // failed sender is also restored along with earlier peers.
              swapped.push({ sender, oldTrack });
              await sender.replaceTrack(freshTrack);
            }
          }
          if (!current()) { await restoreSwapped(); return null; }
        } catch (error) {
          // A partially applied replacement is not a successful switch.
          await restoreSwapped();
          throw error;
        }
        for (const oldTrack of oldTracks) {
          originalStream.removeTrack(oldTrack);
          oldTrack.stop();
        }
        originalStream.addTrack(freshTrack);
        this._watchMicrophoneTrack(originalStream, freshTrack);
        committed = true;
        return freshTrack;
      } finally {
        releaseCommit();
      }
    } finally {
      if (!committed) stopCaptured();
    }
  }

  async setAudioProcessing(opts: {
    echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean;
  }): Promise<void> {
    if (typeof opts.echoCancellation === 'boolean') this.echoCancellation = opts.echoCancellation;
    if (typeof opts.noiseSuppression === 'boolean') this.noiseSuppression = opts.noiseSuppression;
    if (typeof opts.autoGainControl  === 'boolean') this.autoGainControl  = opts.autoGainControl;
    if (!this.isInVoice() || !this.localStream) return;

    try {
      const newTrack = await this._captureAndReplaceMic(this.selectedMicId
        ? { deviceId: { exact: this.selectedMicId }, ...this.audioProcessingConstraints() }
        : this.audioProcessingConstraints());
      if (!newTrack) return; // voice left, selection superseded or disconnected
      const applied = newTrack.getSettings?.() as MediaTrackSettings | undefined;
      if (this.echoCancellation && applied && applied.echoCancellation === false) {
        log.warn({ voice: 'aec_not_applied', applied });
      }
    } catch (err) {
      log.warn({ voice: 'audio_processing_failed', err });
    }
  }

  async setMicDevice(deviceId: string): Promise<void> {
    this.selectedMicId = deviceId;
    localStorage.setItem('bridge:device:mic', deviceId);
    localStorage.setItem('bridge-mic', deviceId);
    if (!this.isInVoice() || !this.localStream) return;
    try {
      const applied = await this._captureAndReplaceMic({
        deviceId: { exact: deviceId }, ...this.audioProcessingConstraints(),
      });
      if (applied) toast(t('rtc_mic_changed', 'Mikrofon değiştirildi ✓'), 'success');
    } catch (err) {
      log.warn('[WebRTC] Microphone replacement failed:', err);
      toast(t('rtc_mic_failed', 'Mikrofon değiştirilemedi'), 'error');
    }
  }

  async setCameraDevice(deviceId: string): Promise<void> {
    this.selectedCameraId = deviceId;
    // The settings UI reads/writes bridge:device:camera; keep the legacy
    // key updated only for backward compatibility with older clients.
    localStorage.setItem('bridge:device:camera', deviceId);
    localStorage.setItem('bridge-camera', deviceId);
    if (!this.videoOn || !this.localStream) {
      // Changing the preference while the first camera prompt is open must
      // invalidate that now-unwanted device's eventual result.
      this._videoChangeGeneration += 1;
      this._videoStartPending = false;
      return;
    }
    try {
      const changed = await this._captureAndReplaceCamera({ deviceId: { exact: deviceId } }, true);
      if (changed) toast(t('rtc_cam_changed', 'Kamera değiştirildi ✓'), 'success');
    } catch (err) {
      log.warn('[WebRTC] Camera replacement failed:', err);
      toast(t('rtc_cam_failed', 'Kamera değiştirilemedi'), 'error');
    }
  }

  async setSpeakerDevice(deviceId: string): Promise<void> {
    const previous = this.selectedSpeakerId;
    this.selectedSpeakerId = deviceId || null;
    applyVoiceOutputDevice(deviceId);
    if (this.selectedSpeakerId !== previous) toast(t('rtc_spk_changed', 'Hoparlör değiştirildi ✓'), 'success');
  }

  registerVoiceE2EEvents(myUserId: string): void {
    voiceE2E()?.registerSocketEvents(this.socket, myUserId);
  }

  // ── Signalling ────────────────────────────────────────────────────────────
  private async _createOffer(targetSocketId: string, peerInfo: PeerInfo): Promise<void> {
    if (!this.currentChannelId || !this.socket.connected) return;
    const pc = this._createPeerConnection(targetSocketId, peerInfo);
    try {
      const offer = await pc.createOffer();
      if (!this._ownsSignalingPeer(targetSocketId, pc)) return;
      await pc.setLocalDescription(offer);
      if (!this._ownsSignalingPeer(targetSocketId, pc)) return;
      this.socket.emit('webrtc:offer', {
        targetSocketId, offer: pc.localDescription, channelId: this.currentChannelId,
        mediaStreams: this._localMediaStreams(),
      });
    } catch (e) { log.error('[WebRTC] Offer error:', e); }
  }

  /**
   * ════════════════════════════════════════════════════════════════════════
   * YENIDEN PAZARLIK (RENEGOTIATION)
   * ════════════════════════════════════════════════════════════════════════
   * KAPATILAN GERCEK KUSUR (P0): kod tabaninda `onnegotiationneeded` ya da
   * herhangi bir yeniden pazarlik yolu YOKTU. Ilk teklif/yanit turundan SONRA
   * `pc.addTrack(...)` cagiran her yol track'i YALNIZCA YEREL olarak ekliyordu;
   * uzak taraf onu HIC ogrenmiyordu.
   *
   * OLCULEN ETKI (iki tarayici, gercek cagri):
   *   paylasimdan ONCE  A: gonderen=audio        B: alan=audio
   *   paylasimdan SONRA A: gonderen=audio,video  B: alan=audio   ← DEGISMEDI
   *   iki taraf da `signalingState = "stable"`   ← pazarlik HIC olmadi
   *
   * Yani EKRAN PAYLASIMI karsi tarafa HIC ULASMIYORDU: paylasan kisi
   * tarayicinin "paylasiyorsun" gostergesini gorur, izleyici HICBIR SEY gormez.
   * Ayni kusur cagri sirasinda acilan KAMERA icin de gecerliydi.
   *
   * Burada teklifi YALNIZCA track EKLEYEN taraf baslatir; karsi taraf mevcut
   * `_handleOffer` yoluyla yanitlar (o yol zaten var olan baglantiyi yeniden
   * kullaniyordu — alma tarafi hazirdi, baslatma tarafi eksikti).
   */
  private async _renegotiate(pc: RTCPeerConnection, targetSocketId: string, strict = false): Promise<void> {
    // Pazarlik zaten surerken ikinci teklif YAPILMAZ.
    if (!this._ownsSignalingPeer(targetSocketId, pc) || pc.signalingState !== 'stable') {
      if (strict) throw new Error('Microphone renegotiation is not ready');
      return;
    }
    try {
      const offer = await pc.createOffer();
      // `createOffer` beklerken karsi taraftan teklif gelmis olabilir.
      if (!this._ownsSignalingPeer(targetSocketId, pc) || pc.signalingState !== 'stable') {
        if (strict) throw new Error('Microphone renegotiation was superseded');
        return;
      }
      await pc.setLocalDescription(offer);
      if (!this._ownsSignalingPeer(targetSocketId, pc)) {
        if (strict) throw new Error('Microphone peer changed');
        return;
      }
      this.socket.emit('webrtc:offer', {
        targetSocketId, offer: pc.localDescription, channelId: this.currentChannelId,
        mediaStreams: this._localMediaStreams(),
      });
    } catch (e) {
      log.error('[WebRTC] Renegotiation error:', e);
      if (strict) throw e;
    }
  }

  /** Track ekleyen/kaldiran akislar sonrasi TUM akranlarla yeniden pazarlik. */
  private async _renegotiateAll(strict = false): Promise<void> {
    for (const [socketId, pc] of this.peers) await this._renegotiate(pc, socketId, strict);
  }

  private async _handleOffer(fromSocketId: string, offer: RTCSessionDescriptionInit, mediaStreams?: unknown): Promise<void> {
    if (!this.currentChannelId || !this.socket.connected || !fromSocketId || !offer) return;
    const pc = this.peers.get(fromSocketId) ?? this._createPeerConnection(fromSocketId, { socketId: fromSocketId });
    try {
      // CAKISMA (glare): iki taraf ayni anda teklif ederse bu taraf GERI ALIR
      // ve yanitlayan olur. Boylece kilitlenme yerine belirlenimci bir sonuc
      // olusur — aksi halde `setRemoteDescription` "wrong state" ile patlar ve
      // paylasim sessizce baslamazdi.
      if (pc.signalingState === 'have-local-offer') {
        await pc.setLocalDescription({ type: 'rollback' } as RTCLocalSessionDescriptionInit);
        if (!this._ownsSignalingPeer(fromSocketId, pc)) return;
      }
      this._setRemoteMediaStreams(pc, mediaStreams);
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      if (!this._ownsSignalingPeer(fromSocketId, pc)) return;
      await this._flushPendingIce(fromSocketId, pc);
      if (!this._ownsSignalingPeer(fromSocketId, pc)) return;
      const answer = await pc.createAnswer();
      if (!this._ownsSignalingPeer(fromSocketId, pc)) return;
      await pc.setLocalDescription(answer);
      if (!this._ownsSignalingPeer(fromSocketId, pc)) return;
      this.socket.emit('webrtc:answer', { targetSocketId: fromSocketId, answer: pc.localDescription,
        channelId: this.currentChannelId, mediaStreams: this._localMediaStreams() });
    } catch (e) { log.error('[WebRTC] Answer error:', e); }
  }

  private async _flushPendingIce(socketId: string, pc: RTCPeerConnection): Promise<void> {
    if (!this._ownsSignalingPeer(socketId, pc) || !pc.remoteDescription) return;
    const pending = this._pendingIce.get(socketId);
    if (!pending?.length) return;
    this._pendingIce.delete(socketId);
    for (const candidate of pending) {
      if (!this._ownsSignalingPeer(socketId, pc)) return;
      try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); }
      catch (err) { log.warn('[WebRTC] Queued ICE candidate rejected:', err); }
    }
  }

  private _createPeerConnection(socketId: string, _peerInfo: PeerInfo): RTCPeerConnection {
    // ════════════════════════════════════════════════════════════════════════
    // AYNI KATILIMCI ICIN IKINCI BAGLANTI KURULMADAN ONCE ESKISI KAPATILIR.
    //
    // `this.peers.set(socketId, pc)` eskisini SESSIZCE degistiriyordu ama
    // KAPATMIYORDU. Yetim `RTCPeerConnection` yasamaya devam eder: medya
    // almayi surdurur, `ontrack` yeniden tetiklenebilir ve CPU/agi bosuna
    // tuketir. Yeniden pazarlik ya da yeniden katilim sirasinda ayni kisi
    // icin iki canli baglanti olusabiliyordu.
    const existing = this.peers.get(socketId);
    if (existing) {
      this._clearPeerDisconnectTimer(socketId);
      this._iceRestartAttempts.delete(socketId);
      // Buffered candidates are scoped to the old SDP/peer connection. Never
      // apply them to a successor that happens to reuse the same socket id.
      this._pendingIce.delete(socketId);
      this.stopAdaptiveBitrate(existing);
      // Retire ownership *before* close(). Some implementations can deliver a
      // state callback synchronously/re-entrantly when closing a connection.
      this.peers.delete(socketId);
      this._screenVideoSenders.delete(existing);
      this._screenAudioSenders.delete(existing);
      existing.close();
    }

    // Sprint 120: I7 — iceTransportPolicy sunucudan gelir; FORCE_TURN=true ise 'relay'
    const pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS.iceServers,
      iceTransportPolicy: ICE_SERVERS.iceTransportPolicy ?? 'all',
    });
    this.peers.set(socketId, pc);

    if (this.localStream) {
      this.localStream.getTracks().forEach(track => pc.addTrack(track, this.localStream!));
    }

    // New peers must receive *both* display video and opted-in audio,
    // without replacing their camera and microphone senders.
    this._attachScreenVideoTo(pc);
    this._attachScreenAudioTo(pc);

    this._preferOpus(pc);
    this.preferVP9(pc);

    pc.onicecandidate = ({ candidate }) => {
      // An ICE event can arrive after this connection was replaced/closed.
      // Never send candidates for an obsolete SDP generation to the new peer.
      if (this.peers.get(socketId) !== pc) return;
      if (candidate) this.socket.emit('webrtc:ice-candidate', { targetSocketId: socketId, candidate, channelId: this.currentChannelId });
    };

    // Faz 12 — kişi-bazlı ses seviyesi ARTIK YOK (uçtan uca kaldırılmış özellik).
    // Buradaki eski kod `bridge-vol-${userId}` okuyup `BridgeVoiceVolume`
    // modülüne uygulatıyordu; ancak üretimde o anahtarı YAZAN kod, uygulayıcıyı
    // KAYDEDEN kod ve bir kullanıcı arayüzü yoktu — yalnız bu okuma kalmıştı.
    // Vestigial bağımlılık kaldırıldı; uzak ses akışının bağlanması değişmedi.
    pc.ontrack = ({ streams, track }) => {
      // An obsolete peer cannot render streams even if it shares the socket id.
      if (this.peers.get(socketId) !== pc || !streams[0]) return;
      const stream = streams[0];
      const announced = this._remoteMediaStreams.get(pc);
      const isScreen = typeof stream.id === 'string' && announced?.screenId === stream.id;
      // SDP MSIDs identify capture streams. A remote camera and display track
      // are both kind=video; label/contentHint and peer-sharing state cannot
      // distinguish them, especially when both are active.
      const kind = track?.kind === 'audio'
        ? (isScreen ? 'screen-audio' : 'audio')
        : (isScreen ? 'screen' : 'video');
      app()?.attachRemoteStream(socketId, stream, kind);
    };

    pc.onconnectionstatechange = () => {
      // ConnectionState events may be queued across close()/replacement.
      // In particular a late `closed`/`failed` must not evict a successor,
      // and a late `connected` must not clear its disconnect grace timer.
      if (this.peers.get(socketId) !== pc) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        this._clearPeerDisconnectTimer(socketId);
        this._iceRestartAttempts.delete(socketId);
        void this._applyOpusParams(pc, this.channelBitrate || 128_000);
        this.startAdaptiveBitrate(pc);
        return;
      }

      if (state === 'disconnected') {
        this.stopAdaptiveBitrate(pc);
        this._schedulePeerDisconnect(socketId, pc, PEER_DISCONNECT_GRACE_MS);
        return;
      }

      if (state === 'failed') {
        this.stopAdaptiveBitrate(pc);
        const attempts = this._iceRestartAttempts.get(socketId) ?? 0;
        if (attempts < MAX_ICE_RESTART_ATTEMPTS && this.peers.get(socketId) === pc && this.socket.connected) {
          this._iceRestartAttempts.set(socketId, attempts + 1);
          try {
            pc.restartIce?.();
            void this._renegotiate(pc, socketId);
            this._schedulePeerDisconnect(socketId, pc, PEER_DISCONNECT_GRACE_MS);
            return;
          } catch (err) {
            log.warn('[WebRTC] ICE restart could not be started:', err);
          }
        }
        this._removePeer(socketId);
        app()?.removeVoicePeer(socketId);
        return;
      }

      if (state === 'closed') {
        this._removePeer(socketId);
        app()?.removeVoicePeer(socketId);
      }
    };

    return pc;
  }

  private _clearPeerDisconnectTimer(socketId: string): void {
    const timer = this._peerDisconnectTimers.get(socketId);
    if (timer !== undefined) clearTimeout(timer);
    this._peerDisconnectTimers.delete(socketId);
  }

  private _schedulePeerDisconnect(socketId: string, pc: RTCPeerConnection, delayMs: number): void {
    this._clearPeerDisconnectTimer(socketId);
    const timer = setTimeout(() => {
      this._peerDisconnectTimers.delete(socketId);
      if (this.peers.get(socketId) !== pc) return;
      if (pc.connectionState === 'connected' || pc.connectionState === 'connecting') return;
      this._removePeer(socketId);
      app()?.removeVoicePeer(socketId);
    }, delayMs);
    this._peerDisconnectTimers.set(socketId, timer);
  }

  private _removePeer(socketId: string): void {
    this._clearPeerDisconnectTimer(socketId);
    this._iceRestartAttempts.delete(socketId);
    const pc = this.peers.get(socketId);
    if (pc) {
      // Drop ownership before close() so a synchronous `closed` callback
      // cannot recursively remove the same peer or affect its successor.
      this.peers.delete(socketId);
      this.stopAdaptiveBitrate(pc);
      this._screenVideoSenders.delete(pc);
      this._screenAudioSenders.delete(pc);
      pc.close();
    }
    this._pendingIce.delete(socketId);
  }

  private _broadcastState(): void {
    if (!this.currentChannelId) return;
    this.socket.emit('voice:state-update', {
      channelId: this.currentChannelId, muted: this.muted,
      deafened: this.deafened, screensharing: this.screenSharing, video: this.videoOn,
    });
  }

  getLocalStream(): MediaStream | null { return this.localStream; }
  isInVoice(): boolean                 { return !!this.currentChannelId; }

  // ── Adaptive bitrate ──────────────────────────────────────────────────────
  startAdaptiveBitrate(pc: RTCPeerConnection): void {
    // `connected` can fire again after an ICE recovery. Keep exactly one ABR
    // sampler per peer instead of leaking a second 3s interval each time.
    this.stopAdaptiveBitrate(pc);
    let lastPacketsLost = 0, lastPacketsSent = 0, currentKbps = 1500;

    const interval = setInterval(async () => {
      if (!pc || pc.connectionState === 'closed') { clearInterval(interval); return; }
      try {
        const stats = await pc.getStats();
        stats.forEach(report => {
          if (report.type !== 'outbound-rtp' || report.kind !== 'video') return;
          const lostDelta  = ((report as Record<string, number>).packetsLost ?? 0) - lastPacketsLost;
          const sentDelta  = ((report as Record<string, number>).packetsSent ?? 0) - lastPacketsSent;
          lastPacketsLost  = (report as Record<string, number>).packetsLost  ?? 0;
          lastPacketsSent  = (report as Record<string, number>).packetsSent  ?? 0;
          if (sentDelta <= 0) return;
          const lossRate = lostDelta / sentDelta;
          let target: number;
          if      (lossRate > 0.10) target = Math.max(200,  currentKbps * 0.5);
          else if (lossRate > 0.05) target = Math.max(300,  currentKbps * 0.75);
          else if (lossRate < 0.01) target = Math.min(4000, currentKbps * 1.1);
          else return;
          if (Math.abs(target - currentKbps) < 50) return;
          currentKbps = target;
          void this._setVideoBitrate(pc, currentKbps);
        });
      } catch { /* non-critical */ }
    }, 3000);

    this._abrIntervals.set(pc, interval);
  }

  private async _setVideoBitrate(pc: RTCPeerConnection, kbps: number): Promise<void> {
    const sender = pc.getSenders().find(s => s.track?.kind === 'video');
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = kbps * 1000;
      await sender.setParameters(params);
    } catch { /* non-fatal */ }
  }

  stopAdaptiveBitrate(pc: RTCPeerConnection): void {
    const iv = this._abrIntervals.get(pc);
    if (iv) clearInterval(iv);
    this._abrIntervals.delete(pc);
  }

  // ── Codec preferences ─────────────────────────────────────────────────────
  private _preferOpus(pc: RTCPeerConnection): void {
    try {
      for (const t of pc.getTransceivers()) {
        if (t.receiver.track?.kind !== 'audio') continue;
        const caps    = RTCRtpSender.getCapabilities?.('audio')?.codecs ?? [];
        const ordered = [
          ...caps.filter(c => c.mimeType.toLowerCase() === 'audio/opus'),
          ...caps.filter(c => c.mimeType.toLowerCase() !== 'audio/opus'),
        ];
        if (ordered.length && t.setCodecPreferences) t.setCodecPreferences(ordered);
      }
    } catch { /* old browser — non-critical */ }
  }

  private async _applyOpusParams(pc: RTCPeerConnection, bitrate = 128_000): Promise<void> {
    try {
      const sender = pc.getSenders().find(s => s.track?.kind === 'audio');
      if (!sender) return;
      const params = sender.getParameters();
      if (!params.encodings?.length) params.encodings = [{}];
      // D15-04-11: the sound profile decides how Opus sends; "own settings" sends as before.
      const opus = p2pOpus(readProfile(), bitrate);
      params.encodings[0].maxBitrate = opus.bitrate;
      if (params.codecs) {
        for (const codec of params.codecs) {
          if (codec.mimeType?.toLowerCase() === 'audio/opus') codec.sdpFmtpLine = mergeFmtp(codec.sdpFmtpLine, opus.fmtp);
        }
      }
      await sender.setParameters(params);
    } catch { /* non-fatal */ }
  }

  preferVP9(pc: RTCPeerConnection): void {
    try {
      for (const t of pc.getTransceivers()) {
        if (t.receiver.track?.kind !== 'video') continue;
        const caps    = RTCRtpSender.getCapabilities?.('video')?.codecs ?? [];
        const ordered = [
          ...caps.filter(c => c.mimeType.toLowerCase() === 'video/vp9'),
          ...caps.filter(c => c.mimeType.toLowerCase() === 'video/vp8'),
          ...caps.filter(c => !['video/vp9', 'video/vp8'].includes(c.mimeType.toLowerCase())),
        ];
        if (ordered.length && t.setCodecPreferences) t.setCodecPreferences(ordered);
      }
    } catch { /* codec preference not supported */ }
  }
}

// BridgeRTC SINIFINI registry'ye kaydet (geriye dönük uyumluluk).
BridgeRegistry.register('BridgeRTC', BridgeRTC as unknown as (...args: unknown[]) => unknown);

// ─────────────────────────────────────────────────────────────────────────────
// Faz 8.3 — SESSİZ ARIZANIN KÖK NEDENİ VE DÜZELTMESİ
//
// Yukarıdaki satır yıllardır SINIFIN KENDİSİNİ kaydediyordu, örneğini değil.
// `BridgeRTC` bir class ve `joinVoice`/`leaveVoice`/`setMuted` prototip
// metotları — static değil. Dolayısıyla:
//
//   const api = BridgeRegistry.get('BridgeRTC');   // → constructor
//   api.joinVoice?.(channelId, serverId);          // → undefined, SESSİZCE hiçbir şey
//
// Çağıran taraf `?.` kullandığı için hata bile fırlamıyordu. Ölçülen sonuç:
// ses kanalı seçildiğinde getUserMedia 0, RTCPeerConnection 0, hata 0.
// Motor hiçbir zaman ÖRNEKLENMEMİŞTİ.
//
// Düzeltme: socket hazır olduğunda tek bir örnek kurulur ve `rtc` adıyla
// kaydedilir — `globals.ts:getRtc()` zaten önce bu adı arıyor.
// Yeni kütüphane yok, ikinci ses yığını yok, WebRTC yeniden yazılmadı.
// ─────────────────────────────────────────────────────────────────────────────

let _rtcInstance: BridgeRTC | null = null;

/** Tek örnek — socket hazırsa kurar, kuruluysa aynısını döndürür. */
export function ensureRtc(): BridgeRTC | null {
  const socket = BridgeRegistry.get<BridgeSocket>('socket');
  if (!socket) return null;

  // Socket.IO reconnects normally reuse the same object. Auth recovery is the
  // deliberate exception: SocketManager tears the rejected socket down and
  // creates a fresh object with the refreshed token. Replace the RTC owner in
  // that case so it never emits or listens on a stale socket.
  if (_rtcInstance && _rtcInstance.socket !== socket) {
    _rtcInstance.destroy();
    _rtcInstance = null;
    // A replacement constructor can fail (malformed transport adapter or a
    // partially initialized browser). Never leave the destroyed old engine
    // reachable while recovery is still pending.
    BridgeRegistry.unregister('rtc');
  }

  if (_rtcInstance) {
    // Kayıt bir şekilde düşmüşse geri koy — motor tek, erişim yolu da tek kalsın.
    if (!BridgeRegistry.has('rtc')) {
      BridgeRegistry.register('rtc', _rtcInstance as unknown as (...args: unknown[]) => unknown);
    }
    return _rtcInstance;
  }
  try {
    const sfuFactory = BridgeRegistry.get<(socket: BridgeSocket) => BridgeRTC>('rtc:sfu-factory');
    _rtcInstance = sfuFactory ? sfuFactory(socket) : new BridgeRTC(socket);
  } catch (err) {
    log.error('BridgeRTC kurulamadı', err);
    return null;
  }
  BridgeRegistry.register('rtc', _rtcInstance as unknown as (...args: unknown[]) => unknown);

  /**
   * Ayarlar → Cihazlar sekmesi kaydettiğinde bunu çağırır
   * (`settings/tabs/DevicesTab.svelte`). Kayıt sayısı SIFIRDI: çağrı sessizce
   * hiçbir şey yapmıyor, cihaz değişikliği AKTİF görüşmeye uygulanmıyordu.
   *
   * İKİNCİ bir RTC sahibi kurulmaz — iş, kanonik motorun mevcut
   * `setMicDevice` yoluna devredilir (o da canlı track değişimini yapar).
   */
  BridgeRegistry.register('voice:applyDeviceSettings', ((payload: unknown) => {
    const p = (payload ?? {}) as {
      micDeviceId?: unknown; speakerDeviceId?: unknown; echoCancellation?: unknown; noiseSuppression?: unknown;
      autoGainControl?: unknown;
    };

    if (typeof p.speakerDeviceId === 'string') void _rtcInstance?.setSpeakerDevice(p.speakerDeviceId);

    // ════════════════════════════════════════════════════════════════════════
    // KAPATILAN GERCEK KUSUR — AYAR CANLI OTURUMA ULASMIYORDU
    // ════════════════════════════════════════════════════════════════════════
    // Bu isleyici payload'dan YALNIZCA `micDeviceId` okuyordu; kullanicinin
    // Ayarlar -> Cihazlar ekraninda actigi/kapattigi YANKI GIDERME ve GURULTU
    // BASTIRMA degerleri sessizce atiliyordu. Ust tarafta bu degerler
    // localStorage'a ve sunucuya yaziliyordu, yani arayuz "kaydedildi" diyor,
    // ses yolu ise eski ayarla calismaya devam ediyordu.
    //
    // AYRICA: `if (!micId) return;` satiri, kullanici belirli bir mikrofon
    // SECMEMISSE (sistem varsayilani) isleyiciyi bastan cikariyordu — bu
    // durumda HICBIR ayar uygulanmiyordu. Varsayilan mikrofon en yaygin
    // durumdur.
    const micId = String(p.micDeviceId ?? '');
    const processing: { echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean } = {};
    if (typeof p.echoCancellation === 'boolean') processing.echoCancellation = p.echoCancellation;
    if (typeof p.noiseSuppression === 'boolean') processing.noiseSuppression = p.noiseSuppression;
    // D15-04-11: a sound profile also sets the automatic gain (the music profile turns it off).
    if (typeof p.autoGainControl === 'boolean') processing.autoGainControl = p.autoGainControl;

    // Tercihler ONCE yazilir: `setMicDevice` track'i yeniden alirken
    // `audioProcessingConstraints()` uzerinden bunlari okur, boylece iki
    // ayri getUserMedia cagrisi yapilmaz.
    if (Object.keys(processing).length && _rtcInstance) {
      if (typeof processing.echoCancellation === 'boolean') {
        _rtcInstance.echoCancellation = processing.echoCancellation;
      }
      if (typeof processing.noiseSuppression === 'boolean') {
        _rtcInstance.noiseSuppression = processing.noiseSuppression;
      }
      if (typeof processing.autoGainControl === 'boolean') {
        _rtcInstance.autoGainControl = processing.autoGainControl;
      }
    }

    if (micId) {
      void _rtcInstance?.setMicDevice(micId);
    } else if (Object.keys(processing).length) {
      void _rtcInstance?.setAudioProcessing(processing);
    }
  }) as unknown as (...args: unknown[]) => unknown);

  log.info('RTC motoru hazır');
  return _rtcInstance;
}

// Socket yaşam döngüsünün sahibi SocketManager'dır; burada yalnız hazır
// olduğu an yakalanır. Zaten bağlıysa hemen kurulur.
// Modül yüklenirken bir kez denenir (socket zaten bağlıysa hemen kurulur),
// değilse socket hazır olduğunda kurulur. `_rtcInstance` guard'ı sayesinde
// olay tekrarlansa da ikinci örnek oluşmaz.
if (typeof document !== 'undefined') {
  ensureRtc();
  // Remains installed for the auth-refresh path, where SocketManager creates a
  // new socket object later in the same application lifetime.
  document.addEventListener('bridge:socket-ready', () => { ensureRtc(); });
}

export { BridgeRTC };
export type { ScreenQuality };
