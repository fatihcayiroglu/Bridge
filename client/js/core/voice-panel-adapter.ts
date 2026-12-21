// client/js/core/voice-panel-adapter.ts
//
// The ONE bridge from the RTC engines (P2P `webrtc.ts` and SFU
// `webrtc-sfu.ts`) to the voice UI. `bridgeApp` was a legacy object contract
// that nothing in the production boot path registers; the Svelte VoicePanel
// owns these effects under explicit `voicePanel:*` registry keys.
//
// The P2P engine had already moved to these keys, the SFU engine had not: in
// SFU mode remote audio was decoded but never attached to a playing element
// and no peer tile, state or video tile was ever rendered (measured with real
// browsers in the P2 media lab). Both engines now share this adapter so the
// two cannot drift apart again.

import { BridgeRegistry } from './bridge-registry.ts';
import { toast } from './utils.ts';

export interface VoicePeerInfo {
  socketId: string;
  userId?: string;
  producers?: Array<{ producerId: string; kind: string }>;
}

export interface VoicePeerState {
  muted?: boolean;
  deafened?: boolean;
  screensharing?: boolean;
  video?: boolean;
}

export interface VoicePanelAdapter {
  toast(msg: string, type: string): void;
  showToast?(msg: string, type: string): void;
  renderVoicePeer(peer: VoicePeerInfo, initiator: boolean): void;
  removeVoicePeer(socketId: string): void;
  attachRemoteStream(socketId: string, stream: MediaStream, kind?: string): void;
  updatePeerState(socketId: string, state: VoicePeerState): void;
  /** Faz K2 — uzak katilimcinin GERCEK konusma durumu. */
  updatePeerSpeaking?(socketId: string, speaking: boolean): void;
  /** SFU: a remote camera / screen producer became consumable. */
  sfuHandleNewProducer(socketId: string, userId: string | undefined, stream: MediaStream, kind: string): void;
}

function reg<T>(name: string): T | null {
  return BridgeRegistry.get<(...args: unknown[]) => unknown>(name) as T | null;
}

// The panel mounts with the voice stage, in parallel with the media join. A
// stream delivered before it registered used to be dropped: the listener had
// the consumer but no <audio> element, so that participant stayed silent
// (voice-media browser suite, 1 December 2026). Calls made before the panel
// registers are held here and handed over by flushVoicePanelBuffer().
type Held = { name: string; socketId: string; args: unknown[]; streams: MediaStream[] };
const MAX_HELD = 256;
let held: Held[] = [];

const isLive = (stream: MediaStream): boolean => stream.getTracks().some(track => track.readyState !== 'ended');

function deliver(name: string, socketId: string, args: unknown[], streams: MediaStream[] = []): void {
  const target = reg<(...a: unknown[]) => void>(`voicePanel:${name}`);
  if (target) { target(...args); return; }
  held.push({ name, socketId, args, streams });
  if (held.length > MAX_HELD) held = held.slice(-MAX_HELD);
}

/** Hand everything held to the panel. The panel calls this right after it registers. */
export function flushVoicePanelBuffer(): void {
  const pending = held;
  held = [];
  for (const entry of pending) {
    if (entry.streams.some(stream => !isLive(stream))) continue;
    const target = reg<(...a: unknown[]) => void>(`voicePanel:${entry.name}`);
    if (target) target(...entry.args);
    else held.push(entry);
  }
}

/** Forget held calls: the call they belonged to is over. */
export function clearVoicePanelBuffer(): void {
  held = [];
}

export const voicePanelAdapter: VoicePanelAdapter = {
  toast,
  showToast: toast,
  renderVoicePeer: (peer, initiator) => deliver('renderVoicePeer', peer.socketId, [peer, initiator]),
  removeVoicePeer: socketId => {
    // A peer that left before the panel existed has nothing to show.
    held = held.filter(entry => entry.socketId !== socketId);
    reg<VoicePanelAdapter['removeVoicePeer']>('voicePanel:removeVoicePeer')?.(socketId);
  },
  attachRemoteStream: (socketId, stream, kind) => deliver('attachRemoteStream', socketId, [socketId, stream, kind], [stream]),
  updatePeerState: (socketId, state) => deliver('updatePeerState', socketId, [socketId, state]),
  updatePeerSpeaking: (socketId, speaking) => deliver('updatePeerSpeaking', socketId, [socketId, speaking]),
  sfuHandleNewProducer: (socketId, userId, stream, kind) => deliver('sfuHandleNewProducer', socketId, [socketId, userId, stream, kind], [stream]),
};
