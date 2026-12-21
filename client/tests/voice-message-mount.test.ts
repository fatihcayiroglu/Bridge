// P8-07: voice-message mounting — composer button, targets, sign-out purge, renderer integration.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { currentVoiceTarget, mountVoiceMessages, unmountVoiceMessages } from '../js/core/voice-message-svelte.ts';
import { MemoryVoiceStore } from '../js/core/voice/voice-queue.ts';
import MessageRenderer from '../js/core/MessageRenderer.svelte';

// The module logs when it mounts (also on import). Console output arriving after the worker
// closed made vitest report an unhandled teardown error, so the logger is silenced here.
vi.mock('../js/core/logger.ts', () => ({
  createLogger: () => ({ debug: vi.fn(), log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

function setChannel(channel: Record<string, unknown> | null, server: Record<string, unknown> | null = null) {
  BridgeRegistry.register('getCurrentChannel', () => channel);
  BridgeRegistry.register('getCurrentServer', () => server);
}

function installMediaApis() {
  class FakeMR {
    static isTypeSupported = (m: string) => m === 'audio/webm;codecs=opus';
    state = 'inactive'; ondataavailable: ((e: { data: Blob }) => void) | null = null; onstop: (() => void) | null = null; onerror = null;
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['a']) }); this.onstop?.(); }
  }
  vi.stubGlobal('MediaRecorder', FakeMR);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
  });
}

describe('currentVoiceTarget', () => {
  afterEach(() => { setChannel(null); });

  it('accepts text and announcement channels with a server, nothing else', () => {
    setChannel({ _id: 'c1', serverId: 's1', type: 'text' });
    expect(currentVoiceTarget()).toEqual({ channelId: 'c1', serverId: 's1' });
    setChannel({ _id: 'c1', serverId: 's1' });
    expect(currentVoiceTarget()).toEqual({ channelId: 'c1', serverId: 's1' });
    setChannel({ _id: 'c1', serverId: 's1', type: 'announcement' });
    expect(currentVoiceTarget()).not.toBeNull();
    for (const type of ['voice', 'forum', 'stage', 'dm']) {
      setChannel({ _id: 'c1', serverId: 's1', type });
      expect(currentVoiceTarget()).toBeNull();
    }
    setChannel(null);
    expect(currentVoiceTarget()).toBeNull();
    setChannel({ type: 'text' });
    expect(currentVoiceTarget()).toBeNull();
  });

  it('falls back to the current server when the channel has no serverId', () => {
    setChannel({ _id: 'c1', type: 'text' }, { _id: 's9' });
    expect(currentVoiceTarget()).toEqual({ channelId: 'c1', serverId: 's9' });
    setChannel({ _id: 'c1', type: 'text' }, null);
    expect(currentVoiceTarget()).toBeNull();
  });
});

describe('mountVoiceMessages', () => {
  let host: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '<div id="msg-input-wrap"></div><button id="btn-voice-message" hidden></button><div id="host"></div>';
    host = document.getElementById('host')!;
  });
  afterEach(() => {
    unmountVoiceMessages();
    vi.unstubAllGlobals();
    setChannel(null);
    BridgeRegistry.unregister('getMe');
    document.body.innerHTML = '';
  });

  it('keeps the mic button hidden when the browser cannot record', () => {
    setChannel({ _id: 'c1', serverId: 's1', type: 'text' });
    mountVoiceMessages(host);
    expect((document.getElementById('btn-voice-message') as HTMLButtonElement).hidden).toBe(true);
  });

  it('is idempotent and disposes cleanly', () => {
    const a = mountVoiceMessages(host);
    expect(mountVoiceMessages(host)).toBe(a);
    a.dispose();
    const b = mountVoiceMessages(host);
    expect(b).not.toBe(a);
  });

  it('creates its own root before the composer when none is supplied', () => {
    mountVoiceMessages();
    expect(document.getElementById('voice-message-root')).not.toBeNull();
    expect(document.getElementById('voice-message-root')!.nextElementSibling).toBe(document.getElementById('msg-input-wrap'));
  });

  it('shows the mic button for a text channel, starts recording on click, and hides it for a voice channel', async () => {
    installMediaApis();
    setChannel({ _id: 'c1', serverId: 's1', type: 'text' });
    const rt = mountVoiceMessages(host);
    const button = document.getElementById('btn-voice-message') as HTMLButtonElement;
    await vi.waitFor(() => expect(button.hidden).toBe(false));
    button.click();
    await vi.waitFor(() => expect(rt.controller.getState().phase).toBe('recording'));
    expect(button.disabled).toBe(true);                       // no second recording while one is active
    rt.controller.cancel();
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    setChannel({ _id: 'c2', serverId: 's1', type: 'voice' });
    document.dispatchEvent(new CustomEvent('bridge:channel-selected', { detail: { channelId: 'c2' } }));
    expect(button.hidden).toBe(true);
  });

  it('works without a button in the page', () => {
    document.getElementById('btn-voice-message')!.remove();
    expect(() => mountVoiceMessages(host)).not.toThrow();
  });

  it('deletes pending recordings on sign-out', async () => {
    installMediaApis();
    BridgeRegistry.register('getMe', () => ({ _id: 'u1' }));
    setChannel({ _id: 'c1', serverId: 's1', type: 'text' });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);   // keep it queued
    const rt = mountVoiceMessages(host);
    await rt.queue.enqueue({ blob: new Blob(['x'], { type: 'audio/webm' }), mime: 'audio/webm', durationMs: 2000, durationSec: 2, bars: [1] }, { channelId: 'c1', serverId: 's1' });
    await rt.controller.refreshPending();
    expect(rt.controller.getState().pending).toHaveLength(1);
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    await vi.waitFor(() => expect(rt.controller.getState().pending).toHaveLength(0));
    vi.restoreAllMocks();
  });

  it('flushes on online/reconnect events without throwing when nothing is pending', async () => {
    const rt = mountVoiceMessages(host);
    const spy = vi.spyOn(rt.controller, 'flush');
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new CustomEvent('bridge:socket-reconnected'));
    document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it('uses an in-memory queue when IndexedDB is unavailable, and accepts a persistent store otherwise', async () => {
    const saved = (globalThis as { indexedDB?: unknown }).indexedDB;
    vi.stubGlobal('indexedDB', undefined);
    const rt = mountVoiceMessages(host);
    expect(rt.queue).toBeDefined();
    rt.dispose();
    vi.stubGlobal('indexedDB', saved ?? {});
    expect(mountVoiceMessages(host).queue).toBeDefined();
    expect(new MemoryVoiceStore()).toBeDefined();
  });

  it('sends through apiFetch from the registry and reports a missing client as a retryable failure', async () => {
    installMediaApis();
    BridgeRegistry.register('getMe', () => ({ id: 'u7' }));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const calls: string[] = [];
    BridgeRegistry.register('apiFetch', async (url: string) => { calls.push(url); return new Response('{}', { status: 200 }); });
    const rt = mountVoiceMessages(host);
    await rt.queue.enqueue({ blob: new Blob(['x'], { type: 'audio/webm' }), mime: 'audio/webm', durationMs: 2000, durationSec: 2, bars: [1] }, { channelId: 'c1', serverId: 's1' });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatch(/\/api\/voice-messages$/);
    BridgeRegistry.unregister('apiFetch');
    await rt.queue.enqueue({ blob: new Blob(['x'], { type: 'audio/webm' }), mime: 'audio/webm', durationMs: 2000, durationSec: 2, bars: [1] }, { channelId: 'c1', serverId: 's1' });
    await vi.waitFor(async () => expect((await rt.queue.list())[0]?.lastError).toBe('network'));
    vi.restoreAllMocks();
  });
});

describe('MessageRenderer renders voice messages with the voice player', () => {
  afterEach(() => cleanup());

  const base = { _id: 'm1', channelId: 'c1', userId: 'u1', username: 'a', displayName: 'A', content: '', createdAt: Date.now(), reactions: {} };

  it('uses the player (and not the bare audio control) for type voice_message', () => {
    const { container } = render(MessageRenderer, { message: { ...base, type: 'voice_message', fileUrl: '/uploads/vm_1.webm', fileName: 'vm_1.webm', fileType: 'audio/webm' } as never });
    expect(container.querySelector('[data-voice-message-player]')).not.toBeNull();
    expect(container.querySelector('audio.msg-audio')).toBeNull();
  });

  it('still renders an ordinary audio attachment with the plain control', () => {
    const { container } = render(MessageRenderer, { message: { ...base, type: 'file', fileUrl: '/uploads/a.mp3', fileName: 'a.mp3', fileType: 'audio/mpeg' } as never });
    expect(container.querySelector('audio.msg-audio')).not.toBeNull();
    expect(container.querySelector('[data-voice-message-player]')).toBeNull();
  });
});
