// client/tests/message-own-echo-before-ack.test.ts
//
// KENDİ MESAJIMIZIN YAYINI, ACK'TEN ÖNCE GELİRSE ÇİFT SATIR OLUŞMAZ.
//
// Ölçüldü (e2e keyboard-journeys "ok tuşlarıyla mesajlar arasında gezinilir",
// CI'da 2/3 ve yerelde 8/20 düşüş): sunucu mesajı kaydedip ÖNCE odaya
// `message:new`, SONRA gönderen sokete `message:ack` yollar. Arada 5–60 ms
// boyunca liste aynı mesajı İKİ KEZ gösteriyordu: gerçek satır (`sent`) ve
// iyimser satır (`pending:<ackId>`). Kullanıcı bir çift satır görür; klavye
// kullanıcısının odaklandığı satır ACK gelince yok olur.
//
// ÇÖZÜM: bizim yazdığımız ve bu kanalda bekleyen bir gönderimimiz varken gelen
// `message:new` kısa süre (ACK'i beklemek üzere) tutulur. ACK gelince iyimser
// satır sunucunun kanonik mesajına YERİNDE dönüşür (`_key` korunur, düğüm aynı
// kalır). ACK gelmezse mesaj süre dolunca eskisi gibi eklenir — kaybolmaz.
//
// Gerçek AppState + gerçek MessageLoader birlikte çalışır; yalnız ağ taklittir.

import { cleanup, render, waitFor } from '@testing-library/svelte';
import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetchMock = vi.hoisted(() => vi.fn());
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: apiFetchMock }));

import AppState from '../js/core/AppState.svelte';
import MessageLoader from '../js/core/MessageLoader.svelte';
import { BridgeRegistry, type AnyFn } from '../js/core/bridge-registry.ts';

type Handler = (...args: unknown[]) => void;
type Msg = Record<string, unknown> & { _id: string };

function apiResponse(messages: unknown[]) {
  return { ok: true, status: 200, url: 'https://bridge.invalid/x', headers: new Headers(), typed: async () => ({ messages, hasMore: false }) } as never;
}

function makeSocket() {
  const handlers = new Map<string, Handler[]>();
  return {
    on(event: string, fn: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    off(event: string, fn: Handler) { handlers.set(event, (handlers.get(event) ?? []).filter(f => f !== fn)); },
    emit() {},
    fire(event: string, ...args: unknown[]) { for (const fn of [...(handlers.get(event) ?? [])]) fn(...args); },
  };
}

const CH = 'ch-1';
const ME = 'u-me';
const list = (): Msg[] => BridgeRegistry.call<Msg[]>('getMessages') ?? [];
const withText = (text: string): Msg[] => list().filter(m => m.content === text);

const pending = (ackId: string, content: string, at: number): Msg => ({
  _id: `pending:${ackId}`, _key: `pending:${ackId}`, ackId, pending: true, queued: false, failed: false,
  channelId: CH, userId: ME, content, createdAt: at,
});
const server = (id: string, content: string, at: number, userId = ME): Msg => ({
  _id: id, channelId: CH, userId, displayName: 'Ada', content, createdAt: at,
});

let socket: ReturnType<typeof makeSocket>;
let appState: ReturnType<typeof mount> | null = null;
const resolvePendingSend = vi.fn();

async function openChannel(): Promise<void> {
  apiFetchMock.mockResolvedValueOnce(apiResponse([]));
  render(MessageLoader);
  document.dispatchEvent(new CustomEvent('bridge:socket-ready'));
  document.dispatchEvent(new CustomEvent('bridge:channel-selected', { detail: { channelId: CH } }));
  await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(BridgeRegistry.call('getMessagesLoading')).toBe(false));
}

beforeEach(() => {
  apiFetchMock.mockReset();
  resolvePendingSend.mockReset();
  socket = makeSocket();
  appState = mount(AppState, { target: document.body });
  BridgeRegistry.call('setMe', { _id: ME, username: 'ada' });
  BridgeRegistry.register('socket', socket as unknown as AnyFn);
  BridgeRegistry.register('resolvePendingSend', resolvePendingSend as unknown as AnyFn);
  for (const key of ['failPendingSend', 'rejectPendingSend', 'noteSpamWarning', 'resolveEditMutation', 'resolveDeleteMutation']) {
    BridgeRegistry.register(key, (() => undefined) as AnyFn);
  }
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  if (appState) unmount(appState);
  appState = null;
  for (const key of ['socket', 'resolvePendingSend', 'failPendingSend', 'rejectPendingSend', 'noteSpamWarning', 'resolveEditMutation', 'resolveDeleteMutation']) {
    BridgeRegistry.unregister(key);
  }
  vi.restoreAllMocks();
});

describe('kendi mesajımızın yayını ACK\'ten önce gelir', () => {
  it('message:new → message:ack arasında liste mesajı TEK satır gösterir; ACK satırı yerinde kanonikleştirir', async () => {
    await openChannel();
    BridgeRegistry.call('appendMessage', pending('a1', 'merhaba', 1_000));

    socket.fire('message:new', { ...server('m-1', 'merhaba', 1_050), edited: false, reactions: [] });
    // Ara durum: çift satır YOK.
    expect(withText('merhaba')).toHaveLength(1);
    expect(withText('merhaba')[0]._id).toBe('pending:a1');

    socket.fire('message:ack', { ackId: 'a1', messageId: 'm-1', channelId: CH, ts: 1_060 });
    const rows = withText('merhaba');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ _id: 'm-1', _key: 'pending:a1', pending: false, displayName: 'Ada', reactions: [] });
    expect(resolvePendingSend).toHaveBeenCalledWith('a1');
  });

  it('ACK hiç gelmezse tutulan yayın süre dolunca eklenir — mesaj kaybolmaz', async () => {
    await openChannel();
    vi.useFakeTimers();
    BridgeRegistry.call('appendMessage', pending('a2', 'kayıp olmasın', 1_000));

    socket.fire('message:new', server('m-2', 'kayıp olmasın', 1_050));
    expect(list().some(m => m._id === 'm-2')).toBe(false);

    vi.advanceTimersByTime(5_000);
    expect(list().some(m => m._id === 'm-2')).toBe(true);
  });

  it('bekleyen gönderimimiz yokken kendi yayınımız (başka sekme) BEKLEMEDEN eklenir', async () => {
    await openChannel();
    socket.fire('message:new', server('m-3', 'öbür sekmeden', 1_000));
    expect(list().map(m => m._id)).toContain('m-3');
  });

  it('başkasının mesajı, bizim bekleyen gönderimimiz varken de BEKLEMEDEN eklenir', async () => {
    await openChannel();
    BridgeRegistry.call('appendMessage', pending('a4', 'benimki', 1_000));
    socket.fire('message:new', server('m-4', 'onunki', 1_010, 'u-other'));
    expect(list().map(m => m._id)).toEqual(['pending:a4', 'm-4']);
  });

  it('ACK yayından ÖNCE gelirse yayın, yerindeki satıra kanonik alanlarını işler', async () => {
    await openChannel();
    BridgeRegistry.call('appendMessage', pending('a5', 'önce ack', 1_000));

    socket.fire('message:ack', { ackId: 'a5', messageId: 'm-5', channelId: CH, ts: 1_040 });
    socket.fire('message:new', { ...server('m-5', 'önce ack', 1_050), displayName: 'Ada L.' });

    const rows = withText('önce ack');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ _id: 'm-5', _key: 'pending:a5', pending: false, displayName: 'Ada L.' });
  });

  it('kanal değişince tutulan yayın eski kanala sızmaz', async () => {
    await openChannel();
    vi.useFakeTimers();
    BridgeRegistry.call('appendMessage', pending('a6', 'eski kanal', 1_000));
    socket.fire('message:new', server('m-6', 'eski kanal', 1_050));

    apiFetchMock.mockResolvedValueOnce(apiResponse([]));
    document.dispatchEvent(new CustomEvent('bridge:channel-selected', { detail: { channelId: 'ch-2' } }));
    vi.advanceTimersByTime(5_000);
    expect(list().some(m => m._id === 'm-6')).toBe(false);
  });
});
