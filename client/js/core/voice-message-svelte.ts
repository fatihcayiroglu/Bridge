// client/js/core/voice-message-svelte.ts
//
// P8-07 — mounts the voice-message recorder into the composer.
//
// The composer's static shell gets one extra button (`#btn-voice-message`, index.html);
// this module binds it (same pattern as the attach/schedule buttons), mounts the
// recording/pending bar above the composer, and owns the lifecycle:
//   · Recording needs a text/announcement channel of a server (DMs and forums are
//     out of scope for this route).
//   · Pending recordings are flushed when the browser reports it is online, when the
//     socket (re)connects, and at sign-in.
//   · Sign-out deletes every pending recording (`bridge:auth-logout`).

import { mount, unmount } from 'svelte';
import VoiceRecorderBar from './voice/VoiceRecorderBar.svelte';
import { BridgeRegistry } from './bridge-registry.ts';
import { createLogger } from './logger.ts';
import { VoiceController } from './voice/voice-controller.ts';
import { VoiceRecorder, type VoiceRecorderOptions } from './voice/voice-recorder.ts';
import { IndexedDbVoiceStore, MemoryVoiceStore, VoiceSendQueue, type VoiceStore } from './voice/voice-queue.ts';
import { makeVoiceSender, type ApiFetchLike } from './voice/voice-send.ts';

const log = createLogger('VoiceMessage');

interface ChannelLike { _id?: string; serverId?: string; type?: string }

const ALLOWED_TYPES = new Set(['text', 'announcement']);

export function currentVoiceTarget(): { channelId: string; serverId: string } | null {
  const channel = BridgeRegistry.call<ChannelLike | null>('getCurrentChannel');
  if (!channel?._id || !ALLOWED_TYPES.has(String(channel.type ?? 'text'))) return null;
  const serverId = channel.serverId ?? BridgeRegistry.call<{ _id?: string } | null>('getCurrentServer')?._id;
  return serverId ? { channelId: String(channel._id), serverId: String(serverId) } : null;
}

function currentUserId(): string | null {
  const me = BridgeRegistry.call<Record<string, unknown> | null>('getMe');
  const id = me?._id ?? me?.id;
  return id ? String(id) : null;
}

function chooseStore(): VoiceStore {
  // Without IndexedDB (private modes, some embedded webviews) recordings live in memory
  // only: still queued and retried, but lost on reload. Said plainly rather than hidden.
  if (typeof indexedDB === 'undefined') { log.warn('IndexedDB yok; sesli mesaj kuyruğu yalnızca bellekte'); return new MemoryVoiceStore(); }
  return new IndexedDbVoiceStore();
}

export interface VoiceMessageRuntime {
  controller: VoiceController;
  queue: VoiceSendQueue;
  dispose(): void;
}

let runtime: VoiceMessageRuntime | null = null;
let instance: ReturnType<typeof mount> | null = null;

export function mountVoiceMessages(target?: HTMLElement): VoiceMessageRuntime {
  if (runtime) return runtime;

  const apiBase = (): string => (globalThis as { BRIDGE_API?: string }).BRIDGE_API || location.origin;
  const apiFetch: ApiFetchLike = (url, init) => {
    const f = BridgeRegistry.get<ApiFetchLike>('apiFetch');
    return f ? f(url, init) : Promise.reject(new Error('apiFetch unavailable'));
  };

  // eslint-disable-next-line prefer-const -- the queue's onChange needs the controller that is built after it
  let controller!: VoiceController;
  const queue = new VoiceSendQueue({
    store: chooseStore(),
    send: makeVoiceSender(apiFetch, apiBase),
    currentUserId,
    isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
    onChange: () => {
      void controller?.refreshPending();
      document.dispatchEvent(new CustomEvent('bridge:voice-queue-changed'));
    },
    onError: (error) => { log.warn('Sesli mesaj kuyruğu çalışamadı', error); },
  });
  controller = new VoiceController({
    queue,
    isSupported: () => VoiceRecorder.isSupported(),
    target: currentVoiceTarget,
    createRecorder: (options: VoiceRecorderOptions) => new VoiceRecorder(options),
  });

  const el = target ?? document.getElementById('voice-message-root') ?? (() => {
    const div = document.createElement('div');
    div.id = 'voice-message-root';
    const anchor = document.getElementById('msg-input-wrap');
    if (anchor?.parentElement) anchor.parentElement.insertBefore(div, anchor);
    else document.body.appendChild(div);
    return div;
  })();
  instance = mount(VoiceRecorderBar, { target: el, props: { controller } });

  const button = document.getElementById('btn-voice-message') as HTMLButtonElement | null;
  const onClick = (event: Event): void => { event.preventDefault(); void controller.start(); };
  const refreshButton = (): void => {
    if (!button) return;
    const ok = controller.getState().supported && currentVoiceTarget() !== null;
    button.hidden = !ok;
    button.disabled = controller.getState().phase !== 'idle';
  };
  button?.addEventListener('click', onClick);
  const unsubscribe = controller.subscribe(refreshButton);

  const flush = (): void => { void controller.flush(); };
  const onLogout = (event: Event): void => { void controller.onSignOut((event as CustomEvent<{ account?: string | null } | null>).detail?.account); };
  document.addEventListener('bridge:channel-selected', refreshButton);
  document.addEventListener('bridge:socket-ready', flush);
  document.addEventListener('bridge:socket-reconnected', flush);
  document.addEventListener('bridge:auth-success', flush);
  document.addEventListener('bridge:auth-logout', onLogout);
  window.addEventListener('online', flush);
  // Recordings left by a previous visit of the SAME user are picked up now.
  queueMicrotask(() => { void controller.refreshPending(); flush(); });

  runtime = {
    controller, queue,
    dispose: () => {
      button?.removeEventListener('click', onClick);
      unsubscribe();
      document.removeEventListener('bridge:channel-selected', refreshButton);
      document.removeEventListener('bridge:socket-ready', flush);
      document.removeEventListener('bridge:socket-reconnected', flush);
      document.removeEventListener('bridge:auth-success', flush);
      document.removeEventListener('bridge:auth-logout', onLogout);
      window.removeEventListener('online', flush);
      controller.dispose();
      if (instance) { void unmount(instance); instance = null; }
      runtime = null;
    },
  };
  log.info('Sesli mesaj kaydı hazır');
  return runtime;
}

export function unmountVoiceMessages(): void { runtime?.dispose(); }

/**
 * A second recorder for the DM panel. It shares the ONE durable queue (so pending channel and DM
 * recordings are flushed, retried and purged together) but posts to the open conversation.
 */
export function createDmVoiceController(peerId: () => string | null): VoiceController {
  const rt = mountVoiceMessages();
  const c = new VoiceController({
    queue: rt.queue,
    isSupported: () => VoiceRecorder.isSupported(),
    target: () => { const id = peerId(); return id ? { dmUserId: id } : null; },
    createRecorder: (options: VoiceRecorderOptions) => new VoiceRecorder(options),
  });
  const refresh = (): void => { void c.refreshPending(); };
  document.addEventListener('bridge:voice-queue-changed', refresh);
  const dispose = c.dispose.bind(c);
  c.dispose = () => { document.removeEventListener('bridge:voice-queue-changed', refresh); dispose(); };
  queueMicrotask(refresh);
  return c;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => mountVoiceMessages(), { once: true });
  else mountVoiceMessages();
}
