// P8-07: DM voice notes in DmPanel (render, live delivery, mic availability).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import DmPanel from '../js/core/DmPanel.svelte';
import { unmountVoiceMessages } from '../js/core/voice-message-svelte.ts';
import { BridgeRegistry, type AnyFn } from '../js/core/bridge-registry.ts';

type Handler = (payload: unknown) => void;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function makeSocket() {
  const handlers = new Map<string, Handler[]>();
  const sent: Array<{ event: string; payload: unknown }> = [];
  return {
    sent,
    on(event: string, fn: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    off(event: string, fn: Handler) { handlers.set(event, (handlers.get(event) ?? []).filter(item => item !== fn)); },
    emit(event: string, payload: unknown) { sent.push({ event, payload }); },
    fire(event: string, payload?: unknown) { for (const fn of [...(handlers.get(event) ?? [])]) fn(payload); },
  };
}

const OWNED = [
  'apiFetch', 'socket', 'getMe', 'recordNavigationLocation', 'toast', 'saveForLater',
  'showFriendsPanel', 'startDmCall', 'showDmPanel', 'openDmPanel', 'getDmConversations',
  'openDm', 'closeDmPanel',
];

/** Sunucu sırası: artan zaman. `n` mesaj, en yenisi `newest` ms. */
function history(n: number, newest: number, prefix = 'm'): Array<Record<string, unknown>> {
  return Array.from({ length: n }, (_, i) => {
    const at = newest - (n - 1 - i) * 1000;
    return { _id: `${prefix}-${at}`, dmId: 'dm-a', userId: 'user-a', displayName: 'Ada', content: `mesaj ${at}`, createdAt: at };
  });
}

let socket: ReturnType<typeof makeSocket>;
let apiFetch: ReturnType<typeof vi.fn>;
let conversations: Array<Record<string, unknown>>;
let pages: Map<string, unknown>;

// jsdom yerleşim hesaplamaz: mesaj listesinin yüksekliği satır sayısıyla
// orantılı modellenir (satır 40px, görünür alan 400px).
const ROW = 40;
const VIEWPORT = 400;
const scrollHeightDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
const clientHeightDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) { await tick(); await Promise.resolve(); }
}

const list = (): HTMLDivElement => document.querySelector<HTMLDivElement>('.dm-messages')!;
const rowIds = (): string[] => [...document.querySelectorAll<HTMLElement>('.dm-message')].map(n => n.dataset.id ?? '');
const olderButton = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('.dm-load-older');
const historyCalls = (): string[] => apiFetch.mock.calls.map(c => String(c[0])).filter(u => u.includes('/dm-a/messages'));
const listCalls = (): number => apiFetch.mock.calls.map(c => String(c[0])).filter(u => u.endsWith('/api/dm')).length;
const dmSends = () => socket.sent.filter(entry => entry.event === 'dm:send');

async function openConversation(): Promise<void> {
  render(DmPanel);
  await waitFor(() => expect(BridgeRegistry.call<unknown[]>('getDmConversations')).toHaveLength(conversations.length));
  BridgeRegistry.call('openDm', 'user-a');
  await waitFor(() => expect(document.querySelector('.dm-composer textarea')).not.toBeNull());
  await flush();
}

function type(text: string): HTMLTextAreaElement {
  const box = document.querySelector<HTMLTextAreaElement>('.dm-composer textarea')!;
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  return box;
}

function press(box: HTMLTextAreaElement, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
  box.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  document.body.innerHTML = '';
  Object.defineProperty(globalThis, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
  if (!globalThis.CSS) Object.defineProperty(globalThis, 'CSS', { configurable: true, value: {} });
  Object.defineProperty(globalThis.CSS, 'escape', { configurable: true, value: (value: string) => value });
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) { return this.classList.contains('dm-messages') ? this.querySelectorAll('.dm-message').length * ROW : 0; },
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) { return this.classList.contains('dm-messages') ? VIEWPORT : 0; },
  });

  conversations = [
    { _id: 'row-a', dmId: 'dm-a', unreadCount: 0, other: { _id: 'user-a', displayName: 'Ada Lovelace' } },
    { _id: 'row-b', dmId: 'dm-b', unreadCount: 0, other: { _id: 'user-b', displayName: 'Grace Hopper' } },
  ];
  pages = new Map();
  apiFetch = vi.fn(async (urlValue: unknown) => {
    const url = String(urlValue);
    if (url.endsWith('/api/dm')) return json(conversations);
    if (url.includes('/dm-a/messages')) {
      const before = new URL(url, 'http://x').searchParams.get('before') ?? '';
      return json(pages.get(before) ?? []);
    }
    return json({});
  });
  socket = makeSocket();
  BridgeRegistry.register('apiFetch', ((...args: unknown[]) => apiFetch(...args)) as AnyFn);
  BridgeRegistry.register('socket', socket as unknown as AnyFn);
  BridgeRegistry.register('getMe', () => ({ id: 'me', displayName: 'Ben', avatarColor: '#00ff00' }));
});

afterEach(() => {
  cleanup();
  for (const key of OWNED) BridgeRegistry.unregister(key);
  if (scrollHeightDesc) Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeightDesc);
  if (clientHeightDesc) Object.defineProperty(Element.prototype, 'clientHeight', clientHeightDesc);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});


vi.mock('../js/core/logger.ts', () => ({
  createLogger: () => ({ debug: vi.fn(), log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('DM voice notes (P8-07)', () => {
  afterEach(() => unmountVoiceMessages());

  it('renders a DM voice note with the voice player and its own waveform, text messages stay text', async () => {
    pages.set('', [
      { _id: 'v1', dmId: 'dm-a', userId: 'user-a', displayName: 'Ada', content: '', fileUrl: '/uploads/vm_1.webm', fileType: 'audio/webm', voiceDuration: 7, voiceWaveform: btoa(String.fromCharCode(1, 2, 3, 4)), createdAt: 1000 },
      { _id: 't1', dmId: 'dm-a', userId: 'user-a', displayName: 'Ada', content: 'merhaba', createdAt: 2000 },
    ]);
    await openConversation();
    const voiceRow = document.querySelector('.dm-message[data-id="v1"]')!;
    await waitFor(() => expect(voiceRow.querySelector('[data-voice-message-player]')).not.toBeNull());
    expect(voiceRow.querySelectorAll('.vm-bar')).toHaveLength(4);
    expect(voiceRow.querySelector('[role="slider"]')!.getAttribute('aria-valuemax')).toBe('7');
    expect(document.querySelector('.dm-message[data-id="t1"] [data-voice-message-player]')).toBeNull();
    expect(document.querySelector('.dm-message[data-id="t1"] p')!.textContent).toBe('merhaba');
  });

  it('a non-audio attachment row is not treated as a voice note', async () => {
    pages.set('', [{ _id: 'f1', dmId: 'dm-a', userId: 'user-a', displayName: 'Ada', content: 'dosya', fileUrl: '/uploads/a.pdf', fileType: 'application/pdf', createdAt: 1000 }]);
    await openConversation();
    expect(document.querySelector('[data-voice-message-player]')).toBeNull();
  });

  it('a voice note arriving live over the socket is shown with the player', async () => {
    await openConversation();
    socket.fire('dm:message', { _id: 'live-v', dmId: 'dm-a', userId: 'user-a', displayName: 'Ada', content: '', fileUrl: '/uploads/vm_2.webm', fileType: 'audio/mp4', voiceDuration: 3, voiceWaveform: null, createdAt: Date.now() });
    await waitFor(() => expect(document.querySelector('.dm-message[data-id="live-v"] [data-voice-message-player]')).not.toBeNull());
  });

  it('shows no mic button when this browser cannot record (jsdom has no MediaRecorder)', async () => {
    await openConversation();
    expect(document.querySelector('.dm-voice-btn')).toBeNull();
  });

  it('with recording support, the mic button starts a recording addressed to the open conversation', async () => {
    class FakeMR {
      static isTypeSupported = (m: string) => m === 'audio/webm;codecs=opus';
      state = 'inactive'; ondataavailable = null; onstop = null; onerror = null;
      start() { this.state = 'recording'; } stop() { this.state = 'inactive'; }
    }
    vi.stubGlobal('MediaRecorder', FakeMR);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) } });
    try {
      await openConversation();
      const mic = document.querySelector<HTMLButtonElement>('.dm-voice-btn');
      expect(mic).not.toBeNull();
      mic!.click();
      await waitFor(() => expect(document.querySelector('.vm-live')).not.toBeNull());
      document.querySelector<HTMLButtonElement>('.vm-cancel')!.click();
      await waitFor(() => expect(document.querySelector('.vm-live')).toBeNull());
    } finally { vi.unstubAllGlobals(); }
  });
});
