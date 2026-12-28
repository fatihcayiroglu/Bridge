// client/js/core/cues/cue-wiring.ts
//
// Which events of the server and of this page become cues (D10-42-11 to 15):
//
//   message      `dm:message`, `gdm:message` from somebody else; `message:new`
//                in a channel only when the person asked for that
//   mention      `notification:mention`, `notification:reply`, `notification:thread_reply`
//   call         when a call panel takes an incoming call (`bridge:cue-ring`); stops
//                on an answer here or elsewhere, a refusal, a missed or ended call
//   connectLost  the realtime connection is gone for more than LOST_AFTER_MS
//   connectBack  it came back after a connectLost
//   voiceJoin / voiceLeave   this person or somebody else, in the voice channel
//
// The server has already left out what was muted. Nothing that somebody wrote
// is shown or said: only who and where, as in the notices of the system.

import { BridgeRegistry } from '../bridge-registry.ts';
import { t } from '../i18n/index.ts';
import { CuePlayer } from './cue-player.ts';

/** A short drop, as when a laptop changes network, is not worth a sound. */
export const LOST_AFTER_MS = 3_000;

interface SocketLike {
  on?(event: string, handler: (payload: unknown) => void): void;
  off?(event: string, handler: (payload: unknown) => void): void;
}

type Payload = Record<string, unknown> | null | undefined;

const text = (p: Payload, ...keys: string[]): string => {
  for (const key of keys) {
    const v = p?.[key];
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 64);
  }
  return '';
};

function meId(): string {
  const me = BridgeRegistry.has('getMe') ? BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe') : null;
  return String(me?._id ?? me?.id ?? '');
}

function inFront(doc: Document): boolean {
  return doc.visibilityState === 'visible' && (typeof doc.hasFocus !== 'function' || doc.hasFocus());
}

export class CueWiring {
  readonly player: CuePlayer;
  private socket: SocketLike | null = null;
  private lostTimer: ReturnType<typeof setTimeout> | null = null;
  private lostSounded = false;
  private readonly names = new Map<string, string>();
  private readonly doc: Document;
  private readonly socketEvents: Array<[string, (p: unknown) => void]>;
  private readonly docEvents: Array<[string, (e: Event) => void]>;

  constructor(player = new CuePlayer(), doc: Document = document) {
    this.player = player;
    this.doc = doc;
    this.socketEvents = [
      ['dm:message', p => this.onDirect(p as Payload, 'dm')],
      ['gdm:message', p => this.onDirect(p as Payload, 'gdm')],
      ['message:new', p => this.onChannelMessage(p as Payload)],
      ['notification:mention', p => this.onMention(p as Payload)],
      ['notification:reply', p => this.onMention(p as Payload)],
      ['notification:thread_reply', p => this.onMention(p as Payload)],
      ['dm:call:ready', p => this.player.stopRing(text(p as Payload, 'callId'))],
      ['dm:call:ended', p => this.player.stopRing(text(p as Payload, 'callId'))],
      ['dm:call:missed', p => this.player.stopRing(text(p as Payload, 'callId'))],
      ['dm:call:declined', p => this.player.stopRing(text(p as Payload, 'callId'))],
      ['gdm:call:over', p => this.player.stopRing(text(p as Payload, 'groupId'))],
    ];
    this.docEvents = [
      ['bridge:socket-ready', () => this.bind()],
      ['bridge:socket-reconnected', () => { this.bind(); this.onBack(); }],
      ['bridge:socket-disconnected', () => this.onLost()],
      ['bridge:cue-ring', e => this.onRing((e as CustomEvent<Payload & { shown?: boolean }>).detail)],
      ['bridge:cue-ring-stop', e => this.player.stopRing(String((e as CustomEvent<{ id?: string }>).detail?.id ?? ''))],
      ['bridge:voice-joined', () => this.player.cue({ kind: 'voiceJoin' }, t('cue_voice_join_self', 'You joined the voice channel'))],
      ['bridge:voice-left', () => this.player.cue({ kind: 'voiceLeave' }, t('cue_voice_leave_self', 'You left the voice channel'))],
      ['bridge:voice-peer', e => this.onPeer((e as CustomEvent<Payload & { joined?: boolean }>).detail)],
      ['pointerdown', () => this.player.unlock()],
      ['keydown', () => this.player.unlock()],
    ];
  }

  start(): void {
    for (const [event, handler] of this.docEvents) this.doc.addEventListener(event, handler, event === 'pointerdown' || event === 'keydown' ? { capture: true, passive: true } : undefined);
    this.bind();
  }

  stop(): void {
    for (const [event, handler] of this.docEvents) this.doc.removeEventListener(event, handler, event === 'pointerdown' || event === 'keydown' ? { capture: true } : undefined);
    this.unbind();
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = null;
    this.player.stopRing();
  }

  private bind(): void {
    const socket = BridgeRegistry.get<SocketLike>('socket') ?? null;
    if (socket === this.socket) return;
    this.unbind();
    this.socket = socket;
    for (const [event, handler] of this.socketEvents) socket?.on?.(event, handler);
  }

  private unbind(): void {
    for (const [event, handler] of this.socketEvents) this.socket?.off?.(event, handler);
    this.socket = null;
  }

  private onDirect(p: Payload, where: 'dm' | 'gdm'): void {
    const from = text(p, 'userId', 'senderId', 'authorId');
    if (!from || from === meId()) return;
    const id = text(p, where === 'dm' ? 'dmId' : 'groupId');
    const open = where === 'dm'
      ? (BridgeRegistry.has('getOpenDmId') ? BridgeRegistry.call<string | null>('getOpenDmId') : null)
      : (BridgeRegistry.has('groupDmPanel:getCurrentGroup')
        ? (BridgeRegistry.call<{ _id?: string } | null>('groupDmPanel:getCurrentGroup')?._id ?? null) : null);
    const name = text(p, 'displayName', 'username') || t('cue_somebody', 'Somebody');
    this.player.cue({ kind: 'message', from, who: name, seen: Boolean(id && open === id && inFront(this.doc)) },
      t('cue_message', 'Message from {name}', { name }));
  }

  private onChannelMessage(p: Payload): void {
    const from = text(p, 'userId');
    if (!from || from === meId()) return;
    const channelId = text(p, 'channelId');
    const current = BridgeRegistry.has('getCurrentChannel')
      ? String(BridgeRegistry.call<{ _id?: string } | null>('getCurrentChannel')?._id ?? '') : '';
    const name = text(p, 'displayName', 'username') || t('cue_somebody', 'Somebody');
    this.player.cue({ kind: 'message', inChannel: true, from, who: name, seen: Boolean(channelId && channelId === current && inFront(this.doc)) },
      t('cue_message', 'Message from {name}', { name }));
  }

  private onMention(p: Payload): void {
    const channelId = text(p, 'channelId');
    const current = BridgeRegistry.has('getCurrentChannel')
      ? String(BridgeRegistry.call<{ _id?: string } | null>('getCurrentChannel')?._id ?? '') : '';
    const name = text(p, 'fromUser', 'displayName', 'username') || t('cue_somebody', 'Somebody');
    const from = text(p, 'fromUserId', 'userId') || undefined;
    this.player.cue({ kind: 'mention', from, who: name, seen: Boolean(channelId && channelId === current && inFront(this.doc)) },
      t('cue_mention', '{name} mentioned you', { name }));
  }

  /**
   * The call panels say when a call rings for this person (a call they refused
   * as busy never does) and when it stops; the server's ended, missed and
   * refused calls stop it too, for a call answered on another device.
   */
  private onRing(p: (Payload & { shown?: boolean }) | null | undefined): void {
    const id = text(p, 'id');
    if (!id) return;
    const name = text(p, 'name') || t('cue_somebody', 'Somebody');
    this.player.startRing(id, t('cue_call', '{name} is calling', { name }), { shown: p?.shown === true, from: text(p, 'from') || undefined, who: name });
  }

  private onLost(): void {
    if (this.lostTimer || this.lostSounded) return;
    this.lostTimer = setTimeout(() => {
      this.lostTimer = null;
      this.lostSounded = true;
      this.player.cue({ kind: 'connectLost' }, t('cue_connect_lost', 'Connection lost. Trying again…'));
    }, LOST_AFTER_MS);
  }

  private onBack(): void {
    if (this.lostTimer) { clearTimeout(this.lostTimer); this.lostTimer = null; }
    if (!this.lostSounded) return;
    this.lostSounded = false;
    this.player.cue({ kind: 'connectBack' }, t('cue_connect_back', 'Connected again'));
  }

  private onPeer(p: (Payload & { joined?: boolean }) | null | undefined): void {
    const socketId = text(p, 'socketId');
    const userId = text(p, 'userId');
    if (userId && userId === meId()) return;
    if (p?.joined) {
      const name = text(p, 'displayName', 'username') || t('cue_somebody', 'Somebody');
      if (socketId) this.names.set(socketId, name);
      this.player.cue({ kind: 'voiceJoin' }, t('cue_voice_join', '{name} joined the voice channel', { name }));
    } else {
      const name = (socketId && this.names.get(socketId)) || text(p, 'displayName') || t('cue_somebody', 'Somebody');
      if (socketId) this.names.delete(socketId);
      this.player.cue({ kind: 'voiceLeave' }, t('cue_voice_leave', '{name} left the voice channel', { name }));
    }
  }
}

let wiring: CueWiring | null = null;

export function startCues(): CueWiring {
  if (!wiring) {
    wiring = new CueWiring();
    wiring.start();
    BridgeRegistry.register('cueSample', (kind: string, volume: number) =>
      wiring?.player.sample(kind as Parameters<CuePlayer['sample']>[0], volume));
  }
  return wiring;
}

export function stopCues(): void {
  wiring?.stop();
  wiring = null;
}
