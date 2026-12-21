import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../js/core/i18n/index.ts';
import { fireEvent } from '@testing-library/svelte';
import { flushSync, mount, unmount } from 'svelte';
import MessageListPanel from '../js/core/MessageListPanel.svelte';
import type { MessageData } from '../js/core/MessageRenderer.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.js';
import { resetMessageOperationSyncForTests } from '../js/core/local-first/message-operation-sync.ts';
import { apiFetch } from '../js/core/api-fetch.js';
import { getAPI } from '../js/core/globals.js';
import { clearPermsCache, PERM_MANAGE_MESSAGES } from '../js/core/permissions/myPermissions.ts';

// Duyuru yayınlama (crosspost), mesaj raporu ve sabitleme yetki sinyali panel
// içinde DOĞRUDAN modül import'u üzerinden apiFetch çağırır (BridgeRegistry
// üzerinden değil). Aşağıdaki dosya düzeyinde sahte, yalnızca apiFetch dışa
// aktarımını değiştirir: modülün diğer dışa aktarımları ve kayıt yan etkisi
// (BridgeRegistry.register) olduğu gibi kalır; mevcut testler apiFetch'i hiç
// çağırmadığı için davranışları değişmez. Sahte Response'lar gerçek sözleşme
// biçimini (ok, status, json) taşır.
vi.mock('../js/core/api-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../js/core/api-fetch.js')>();
  return { ...actual, apiFetch: vi.fn() };
});

const registryKeys = [
  'getMessages', 'getMessagesLoading', 'getMessagesError', 'getMessagesHasMore',
  'getCurrentChannel', 'getMe', 'loadMessages', 'loadOlderMessages',
  'jumpToMessage', 'retrySend', 'setReplyTarget', 'startEditMessage',
  'deleteMessage', 'saveForLater', 'socket',
  // Kenar-yolu testlerinin kayıtları — önceki testlerde kayıtsız kalırlar;
  // burada listelenmeleri beforeEach ve afterEach temizliğini tamamlar.
  'getFirstUnreadMessageId', 'getMessagesOffline', 'getCurrentServer',
  'openThread', 'toast', 'getSocketConnected',
];

function makeMessage(overrides: Partial<MessageData> = {}): MessageData {
  return {
    _id: 'm-1',
    userId: 'u-1',
    displayName: 'Ada',
    content: 'Bridge message',
    createdAt: 1_754_000_000_000,
    channelId: 'ch-1',
    ...overrides,
  };
}

describe('MessageListPanel deep state and lifecycle behavior', () => {
  let messages: MessageData[];
  let loading: boolean;
  let error: string;
  let hasMore: boolean;
  let currentChannel: { _id: string; type?: string } | null;
  let me: { _id?: string; id?: string } | null;
  let host: HTMLDivElement;
  let instance: ReturnType<typeof mount> | null;
  let loadOlder: ReturnType<typeof vi.fn>;

  function registerBase(): void {
    BridgeRegistry.register('getMessages', () => messages);
    BridgeRegistry.register('getMessagesLoading', () => loading);
    BridgeRegistry.register('getMessagesError', () => error);
    BridgeRegistry.register('getMessagesHasMore', () => hasMore);
    BridgeRegistry.register('getCurrentChannel', () => currentChannel);
    BridgeRegistry.register('getMe', () => me);
    BridgeRegistry.register('loadMessages', vi.fn());
    BridgeRegistry.register('loadOlderMessages', loadOlder);
  }

  function mountList(): void {
    host = document.createElement('div');
    host.id = 'messages-area';
    document.body.appendChild(host);
    instance = mount(MessageListPanel, { target: host });
    flushSync();
  }

  beforeEach(() => {
    for (const key of registryKeys) BridgeRegistry.unregister(key);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    messages = [];
    loading = false;
    error = '';
    hasMore = false;
    currentChannel = { _id: 'ch-1' };
    me = { _id: 'u-me' };
    instance = null;
    loadOlder = vi.fn(async () => undefined);
    // Sabitleme yetkisi sunucu başına ÖNBELLEKLENİR (myPermissions.ts): testler
    // arasında bayat izin sızmasın. apiFetch sahtesi de fail-closed başlar —
    // beklenmeyen bir çağrı { ok: false } görür, asla gerçek ağa gitmez.
    clearPermsCache();
    vi.mocked(apiFetch).mockReset();
    vi.mocked(apiFetch).mockResolvedValue({ ok: false, status: 503 } as unknown as Response);
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    }));
    Object.defineProperty(globalThis, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    resetMessageOperationSyncForTests();
    registerBase();
  });

  afterEach(async () => {
    if (instance) await unmount(instance);
    resetMessageOperationSyncForTests();
    for (const key of registryKeys) BridgeRegistry.unregister(key);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('P7 A5: clicking my existing reaction queues desired-state OFF (never a blind toggle)', async () => {
    messages = [makeMessage({ _id: 'reacted', reactions: { '👍': ['u-me', 'u-2'] } as never })];
    const emit = vi.fn();
    BridgeRegistry.register('socket', { emit } as never);
    mountList();
    await fireEvent.click(host.querySelector<HTMLElement>('[data-id="reacted"] .msg-reaction')!);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('message:react', expect.objectContaining({
      messageId: 'reacted', channelId: 'ch-1', emoji: '👍', active: false,
    })));
  });

  it('P7 A5: a reaction made while disconnected is kept durable and the user is told it is waiting', async () => {
    messages = [makeMessage({ _id: 'offline-react', channelId: undefined as never, reactions: { '🔥': ['u-2'] } as never })];
    const emit = vi.fn();
    const toastFn = vi.fn();
    BridgeRegistry.register('socket', { emit } as never);
    BridgeRegistry.register('getSocketConnected', () => false);
    BridgeRegistry.register('toast', toastFn);
    try {
      mountList();
      await fireEvent.click(host.querySelector<HTMLElement>('[data-id="offline-react"] .msg-reaction')!);
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(t('ui_offline_waiting'), 'info', undefined));
      expect(emit).not.toHaveBeenCalled();
    } finally {
      BridgeRegistry.unregister('getSocketConnected');
      BridgeRegistry.unregister('toast');
    }
  });

  it('recognizes the supported id-only user shape and delegates owned-message actions', async () => {
    me = { id: 'u-me' };
    messages = [
      makeMessage({ _id: 'owned', userId: 'u-me' }),
      makeMessage({ _id: 'failed', userId: 'u-me', failed: true, ackId: 'ack-1' }),
    ];
    const reply = vi.fn();
    const edit = vi.fn();
    const remove = vi.fn();
    const save = vi.fn();
    const retry = vi.fn();
    const emit = vi.fn();
    BridgeRegistry.register('setReplyTarget', reply);
    BridgeRegistry.register('startEditMessage', edit);
    BridgeRegistry.register('deleteMessage', remove);
    BridgeRegistry.register('saveForLater', save);
    BridgeRegistry.register('retrySend', retry);
    BridgeRegistry.register('socket', { emit } as never);

    mountList();
    const owned = host.querySelector<HTMLElement>('[data-id="owned"]')!;
    await fireEvent.click(owned.querySelector('[aria-label="Yanıtla"]')!);
    await fireEvent.click(owned.querySelector('[aria-label="Düzenle"]')!);
    await fireEvent.click(owned.querySelector('[aria-label="Sil"]')!);
    await fireEvent.click(owned.querySelector(`[aria-label="${t('msg_action_save')}"]`)!);
    await fireEvent.click(owned.querySelector('[aria-label="Tepki ekle"]')!);
    flushSync();
    await fireEvent.click(owned.querySelector('.msg-emoji-row button')!);
    await fireEvent.click(host.querySelector('[data-id="failed"] button')!);

    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ _id: 'owned' }));
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ _id: 'owned' }));
    expect(remove).toHaveBeenCalledWith('owned');
    expect(save).toHaveBeenCalledWith({ destinationType: 'channel', destinationId: 'ch-1', messageId: 'owned' });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(
      'message:react',
      expect.objectContaining({
        messageId: 'owned',
        channelId: 'ch-1',
        active: true,
        clientNonce: expect.any(String),
      }),
    ));
    expect(retry).toHaveBeenCalledWith('ack-1');
  });

  it('fails closed when a save races with channel removal and tolerates a missing socket owner', async () => {
    messages = [makeMessage({ _id: 'race', channelId: undefined })];
    const save = vi.fn();
    const emit = vi.fn();
    BridgeRegistry.register('saveForLater', save);
    BridgeRegistry.register('socket', { emit } as never);
    mountList();

    currentChannel = null;
    const article = host.querySelector<HTMLElement>('[data-id="race"]')!;
    await fireEvent.click(article.querySelector(`[aria-label="${t('msg_action_save')}"]`)!);
    BridgeRegistry.unregister('socket');
    await fireEvent.click(article.querySelector('[aria-label="Tepki ekle"]')!);
    flushSync();
    await expect(fireEvent.click(article.querySelector('.msg-emoji-row button')!)).resolves.toBe(true);

    expect(save).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('keeps grouping boundaries for systems, replies, missing authors, and expired windows', () => {
    const start = 1_754_000_000_000;
    messages = [
      makeMessage({ _id: 'a', userId: 'u-1', createdAt: start }),
      makeMessage({ _id: 'different', userId: 'u-2', createdAt: start + 1 }),
      makeMessage({ _id: 'compact', userId: 'u-2', createdAt: start + 2 }),
      makeMessage({ _id: 'system', userId: 'u-2', type: 'system', createdAt: start + 3 }),
      makeMessage({ _id: 'after-system', userId: 'u-2', createdAt: start + 4 }),
      makeMessage({ _id: 'reply', userId: 'u-2', createdAt: start + 5, replyTo: { _id: 'a', content: 'a' } }),
      makeMessage({ _id: 'anonymous', userId: '', createdAt: start + 6 }),
      makeMessage({ _id: 'expired', userId: '', createdAt: start + 5 * 60_000 + 7 }),
    ];
    mountList();

    expect(host.querySelector('[data-id="different"]')).not.toHaveClass('msg-compact');
    expect(host.querySelector('[data-id="compact"]')).toHaveClass('msg-compact');
    expect(host.querySelector('[data-id="after-system"]')).not.toHaveClass('msg-compact');
    expect(host.querySelector('[data-id="reply"]')).not.toHaveClass('msg-compact');
    expect(host.querySelector('[data-id="anonymous"]')).not.toHaveClass('msg-compact');
    expect(host.querySelector('[data-id="expired"]')).not.toHaveClass('msg-compact');
  });

  it('contains synchronous pagination failures, releases the lock, and allows retry', async () => {
    const failure = new Error('page unavailable');
    loadOlder.mockImplementationOnce(() => { throw failure; }).mockResolvedValueOnce(undefined);
    messages = [makeMessage()];
    hasMore = true;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mountList();
    Object.defineProperties(host, {
      scrollHeight: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 300 },
    });

    await Promise.resolve(); // drain the initial stick-to-bottom microtask
    host.scrollTop = 0;
    host.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('[MessageListPanel]', 'Eski mesaj sayfası yüklenemedi', failure));
    await Promise.resolve(); // allow the finally block to release the lock
    host.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(2));
  });

  it('coalesces concurrent older-page requests and preserves the scroll anchor', async () => {
    let resolvePage!: () => void;
    const page = new Promise<void>((resolve) => { resolvePage = resolve; });
    loadOlder.mockReturnValue(page);
    messages = [makeMessage()];
    hasMore = true;
    let scrollHeight = 800;
    mountList();
    Object.defineProperties(host, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 300 },
    });
    await Promise.resolve(); // drain the initial stick-to-bottom microtask
    host.scrollTop = 10;

    host.dispatchEvent(new Event('scroll'));
    host.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(loadOlder).toHaveBeenCalledOnce());
    scrollHeight = 1000;
    resolvePage();
    await vi.waitFor(() => expect(host.scrollTop).toBe(210));
  });

  it('retries a pending reply jump when the target arrives and clears its highlight timer', async () => {
    vi.useFakeTimers();
    const clearTimer = vi.spyOn(window, 'clearTimeout');
    messages = [makeMessage({ _id: 'existing' })];
    mountList();
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

    BridgeRegistry.call('jumpToMessage', 'late');
    messages = [...messages, makeMessage({ _id: 'late', userId: 'u-2' })];
    document.dispatchEvent(new CustomEvent('bridge:messages-updated'));
    await Promise.resolve();
    flushSync();
    await Promise.resolve();

    const late = host.querySelector<HTMLElement>('[data-id="late"]')!;
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(late).toHaveClass('msg-jump-highlight');
    BridgeRegistry.call('jumpToMessage', 'late');
    expect(clearTimer).toHaveBeenCalled();
    vi.advanceTimersByTime(1600);
    expect(late).not.toHaveClass('msg-jump-highlight');
  });

  it('implements one-tab-stop arrow, Home, and End navigation without stealing child focus', async () => {
    messages = [
      makeMessage({ _id: 'm-1', userId: 'u-1' }),
      makeMessage({ _id: 'm-2', userId: 'u-2' }),
      makeMessage({ _id: 'm-3', userId: 'u-3' }),
    ];
    mountList();
    const articles = [...host.querySelectorAll<HTMLElement>('article.msg')];
    expect(articles.map((article) => article.tabIndex)).toEqual([-1, -1, 0]);

    articles[2].focus();
    await fireEvent.keyDown(articles[2], { key: 'ArrowUp' });
    await Promise.resolve();
    flushSync();
    expect(document.activeElement).toBe(articles[1]);

    await fireEvent.keyDown(articles[1], { key: 'Home' });
    await Promise.resolve();
    expect(document.activeElement).toBe(articles[0]);

    await fireEvent.keyDown(articles[0], { key: 'End' });
    await Promise.resolve();
    expect(document.activeElement).toBe(articles[2]);

    await fireEvent.keyDown(articles[2], { key: 'ArrowDown' });
    await Promise.resolve();
    expect(document.activeElement).toBe(articles[2]);
    await fireEvent.keyDown(articles[2], { key: 'PageDown' });
    expect(document.activeElement).toBe(articles[2]);

    const reply = articles[2].querySelector<HTMLButtonElement>('[aria-label="Yanıtla"]')!;
    reply.focus();
    await fireEvent.keyDown(reply, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(reply);
  });

  it('starts arrow navigation from the focused row after its pending ID changes', async () => {
    const first = makeMessage({ _id: 'm-1' });
    const pending = makeMessage({ _id: 'pending:m-2', _key: 'local:m-2', pending: true });
    messages = [first, pending];
    mountList();
    const [firstRow, focusedRow] = host.querySelectorAll<HTMLElement>('article.msg');
    focusedRow.focus();

    messages = [first, { ...pending, _id: 'm-2', pending: false }, makeMessage({ _id: 'm-3' })];
    document.dispatchEvent(new CustomEvent('bridge:messages-updated'));
    flushSync();
    expect(focusedRow.dataset.id).toBe('m-2');
    expect(document.activeElement).toBe(focusedRow);
    expect(focusedRow.tabIndex).toBe(0);

    await fireEvent.keyDown(focusedRow, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(firstRow);
    expect(firstRow.tabIndex).toBe(0);
  });

  it('resynchronizes from the channel-selected event and maintains the welcome owner', () => {
    const welcome = document.createElement('div');
    welcome.id = 'ch-welcome';
    document.body.appendChild(welcome);
    currentChannel = null;
    messages = [makeMessage()];
    mountList();
    expect(welcome.style.display).toBe('');
    expect(host.querySelector('[data-id="m-1"]')).not.toBeInTheDocument();

    currentChannel = { _id: 'ch-1' };
    document.dispatchEvent(new CustomEvent('bridge:channel-selected'));
    flushSync();
    expect(welcome.style.display).toBe('none');
    expect(host.querySelector('[data-id="m-1"]')).toBeInTheDocument();
  });

  it('uses the scrollTop fallback when smooth scrolling is unavailable', async () => {
    messages = [makeMessage()];
    mountList();
    Object.defineProperties(host, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 300 },
      scrollTo: { configurable: true, value: undefined },
    });
    host.scrollTop = 100;
    host.dispatchEvent(new Event('scroll'));
    flushSync();

    await fireEvent.click(host.querySelector('.jump-latest')!);
    expect(host.scrollTop).toBe(1000);
  });

  it('does not force-scroll an updated list while the reader is away from the bottom', async () => {
    messages = [
      makeMessage({ _id: 'parent', content: 'Loaded parent' }),
      makeMessage({ _id: 'snapshot', userId: 'u-2', replyTo: { _id: 'missing', content: 'Stored snapshot' } }),
    ];
    mountList();
    Object.defineProperties(host, {
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 300 },
    });
    await Promise.resolve();
    host.scrollTop = 100;
    host.dispatchEvent(new Event('scroll'));
    expect(host.querySelector('[data-id="snapshot"] [data-reply-state="snapshot"]')).toHaveTextContent('Stored snapshot');

    messages = [...messages, makeMessage({ _id: 'new', userId: 'u-3' })];
    document.dispatchEvent(new CustomEvent('bridge:messages-updated'));
    await Promise.resolve();
    flushSync();
    expect(host.scrollTop).toBe(100);
  });

  it('selects reduced-motion and default smooth jump behavior when media-query support changes', async () => {
    messages = [makeMessage()];
    mountList();
    const scrollTo = vi.fn();
    Object.defineProperties(host, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 300 },
      scrollTo: { configurable: true, value: scrollTo },
    });
    await Promise.resolve();

    Object.defineProperty(globalThis, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: true })),
    });
    host.scrollTop = 100;
    host.dispatchEvent(new Event('scroll'));
    flushSync();
    await fireEvent.click(host.querySelector('.jump-latest')!);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1000, behavior: 'auto' });

    Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: undefined });
    host.scrollTop = 100;
    host.dispatchEvent(new Event('scroll'));
    flushSync();
    await fireEvent.click(host.querySelector('.jump-latest')!);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1000, behavior: 'smooth' });
  });

  it('does not mutate a relinquished scroller when an older-page request resolves after unmount', async () => {
    let resolvePage!: () => void;
    loadOlder.mockReturnValue(new Promise<void>((resolve) => { resolvePage = resolve; }));
    messages = [makeMessage()];
    hasMore = true;
    mountList();
    let scrollHeight = 800;
    Object.defineProperties(host, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, value: 300 },
    });
    await Promise.resolve();
    host.scrollTop = 0;
    host.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(loadOlder).toHaveBeenCalledOnce());
    await unmount(instance!);
    instance = null;

    scrollHeight = 1000;
    resolvePage();
    await Promise.resolve();
    await Promise.resolve();
    expect(BridgeRegistry.has('jumpToMessage')).toBe(false);
    expect(host.scrollTop).toBe(0);
  });

  it('uses safe empty defaults when registry owners are unavailable', async () => {
    if (instance) await unmount(instance);
    instance = null;
    for (const key of registryKeys) BridgeRegistry.unregister(key);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const welcome = document.createElement('div');
    welcome.id = 'ch-welcome';
    document.body.appendChild(welcome);
    mountList();

    expect(host.querySelector('[role="log"]')).toHaveAttribute('aria-busy', 'false');
    expect(host.querySelector('article')).not.toBeInTheDocument();
    expect(welcome.style.display).toBe('');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('getMessages'));
  });

  // Final21 UX (U-11): sıradaki (yerel zamanlı) mesaj, ondan önce yazılıp SONRA teslim edilen
  // (sunucu zamanlı) mesajların ÜSTÜNDE kalıyordu (ölçüldü). Teslim edilmemişler hep en altta.
  it('renders undelivered rows after every delivered row, each group in its own order', () => {
    messages = [
      makeMessage({ _id: 'a', content: 'A', createdAt: 100 }),
      makeMessage({ _id: 'pending:b', content: 'B', createdAt: 50, pending: true, queued: true }),
      makeMessage({ _id: 'c', content: 'C', createdAt: 200 }),
      makeMessage({ _id: 'pending:d', content: 'D', createdAt: 60, failed: true }),
    ];
    mountList();
    expect([...host.querySelectorAll('article.msg')].map((a) => a.getAttribute('data-id'))).toEqual(['a', 'c', 'pending:b', 'pending:d']);
  });

  it('a failed row\'s "Sil" discards through the composer owner', () => {
    const discard = vi.fn();
    BridgeRegistry.register('discardSend', discard);
    me = { _id: 'u-me' };
    messages = [makeMessage({ _id: 'pending:x', userId: 'u-me', failed: true, ackId: 'ack-x' })];
    mountList();
    (host.querySelector<HTMLButtonElement>('.msg-delivery-discard'))!.click();
    expect(discard).toHaveBeenCalledWith('ack-x');
    BridgeRegistry.unregister('discardSend');
  });

  // Final21 UX (U-06): yeni sunucu kuran ve orada TEK başına olan kullanıcıya boş kanal,
  // "ilk mesajı sen gönder" yerine asıl sonraki adımı (davet) sunar.
  describe('empty channel in a single-member server', () => {
    let members: Array<{ _id: string }>;
    let invite: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      members = [{ _id: 'u-me' }];
      invite = vi.fn();
      BridgeRegistry.register('getCurrentServerMembers', () => members);
      BridgeRegistry.register('openInvitePanel', invite);
    });
    afterEach(() => {
      BridgeRegistry.unregister('getCurrentServerMembers');
      BridgeRegistry.unregister('openInvitePanel');
    });

    it('offers the invite and opens the canonical invite panel', () => {
      mountList();
      const cta = host.querySelector<HTMLButtonElement>('.msg-state-cta');
      expect(cta?.textContent).toBe('Arkadaşlarını davet et');
      expect(host.querySelector('.msg-state-empty')?.textContent).toMatch(/şimdilik yalnızsın/);
      cta!.click();
      expect(invite).toHaveBeenCalledTimes(1);
    });

    it('keeps the plain empty state once someone else is in the server (members event)', () => {
      mountList();
      expect(host.querySelector('.msg-state-cta')).not.toBeNull();
      members = [{ _id: 'u-me' }, { _id: 'u-2' }];
      document.dispatchEvent(new CustomEvent('bridge:members-updated', { detail: { serverId: 's' } }));
      flushSync();
      expect(host.querySelector('.msg-state-cta')).toBeNull();
      expect(host.querySelector('.msg-state-empty')?.textContent).toMatch(/ilk mesajı sen gönder/);
    });

    it('no invite owner, no dead button', () => {
      BridgeRegistry.unregister('openInvitePanel');
      mountList();
      expect(host.querySelector('.msg-state-cta')).toBeNull();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // DUYURU YAYINLAMA, MODERASYON VE OKUNMAMIŞ GEZİNME — kenar yolları
  // ════════════════════════════════════════════════════════════════════════
  // Panelin ağ ve izin sinyaliyle konuşan yolları: crosspost (duyuru yayını),
  // mesaj raporu, sabitleme, thread açma, ilk-okunmamış gezinme ve çevrimdışı
  // önbellek notu. api-fetch modülü dosya başında sahtelenir; sahte
  // Response'lar gerçek sözleşme biçimini (ok, status, json) taşır.
  describe('MessageListPanel announcements, moderation, and unread navigation', () => {
    const fakeResponse = (body: unknown, ok = true, status = 200): Response =>
      ({ ok, status, json: async () => body } as unknown as Response);

    it('publishes an owned announcement to follower channels and toasts the count', async () => {
      currentChannel = { _id: 'ch-1', type: 'announcement' };
      messages = [makeMessage({ _id: 'm-1', userId: 'u-me' })];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ ok: true, crosspostedTo: 3 }));
      mountList();

      await fireEvent.click(host.querySelector(`[data-id="m-1"] [aria-label="${t('announcement_publish_followers')}"]`)!);
      expect(apiFetch).toHaveBeenCalledWith(`${getAPI()}/api/v1/channels/ch-1/messages/m-1/crosspost`, { method: 'POST' });
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t('announcement_published_count', 'Duyuru {count} takipçi kanala yayınlandı.', { count: 3 }), 'success', undefined));
    });

    it('publishes a zero-follower announcement and still reports success distinctly', async () => {
      currentChannel = { _id: 'ch-1', type: 'announcement' };
      messages = [makeMessage({ _id: 'm-1', userId: 'u-me' })];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ ok: true, crosspostedTo: 0 }));
      mountList();

      await fireEvent.click(host.querySelector(`[data-id="m-1"] [aria-label="${t('announcement_publish_followers')}"]`)!);
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_duyuru_yayinlandi_henuz_takipci_kanal_yok", "Duyuru yayınlandı; henüz takipçi kanal yok."), 'success', undefined));
    });

    it('surfaces safe toasts for publish rejections and unverifiable payloads', async () => {
      currentChannel = { _id: 'ch-1', type: 'announcement' };
      messages = [makeMessage({ _id: 'm-1', userId: 'u-me' })];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      const crosspost = () => host.querySelector(`[data-id="m-1"] [aria-label="${t('announcement_publish_followers')}"]`)!;
      mountList();

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({}, false, 503));
      await fireEvent.click(crosspost());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(t('error_server'), 'error', undefined));

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ ok: false }));
      await fireEvent.click(crosspost());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_duyuru_yaniti_dogrulanamadi_tekrar_deneyin", "Duyuru yanıtı doğrulanamadı. Tekrar deneyin."), 'error', undefined));
    });

    it('falls back to the announcement error text when the publish request throws', async () => {
      currentChannel = { _id: 'ch-1', type: 'announcement' };
      messages = [makeMessage({ _id: 'm-1', userId: 'u-me' })];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      vi.mocked(apiFetch).mockRejectedValueOnce(new Error('sunucu yok'));
      mountList();

      await fireEvent.click(host.querySelector(`[data-id="m-1"] [aria-label="${t('announcement_publish_followers')}"]`)!);
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_duyuru_yayinlanamadi", "Duyuru yayınlanamadı."), 'error', undefined));
    });

    it('skips channel-less publishes and ignores a second message while one is in flight', async () => {
      currentChannel = { _id: 'ch-1', type: 'announcement' };
      messages = [
        makeMessage({ _id: 'm-noc', userId: 'u-me', channelId: undefined }),
        makeMessage({ _id: 'm-a', userId: 'u-me' }),
        makeMessage({ _id: 'm-c', userId: 'u-me' }),
      ];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      let resolveFetch!: (value: Response) => void;
      vi.mocked(apiFetch).mockReturnValueOnce(new Promise<Response>((resolve) => { resolveFetch = resolve; }));
      mountList();
      const crosspost = (id: string) => host.querySelector(`[data-id="${id}"] [aria-label="${t('announcement_publish_followers')}"]`)!;

      await fireEvent.click(crosspost('m-noc'));
      expect(apiFetch).not.toHaveBeenCalled();
      await fireEvent.click(crosspost('m-a'));
      expect(apiFetch).toHaveBeenCalledTimes(1);
      await fireEvent.click(crosspost('m-c'));
      expect(apiFetch).toHaveBeenCalledTimes(1);

      resolveFetch(fakeResponse({ ok: true, crosspostedTo: 2 }));
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t('announcement_published_count', 'Duyuru {count} takipçi kanala yayınlandı.', { count: 2 }), 'success', undefined));
    });

    it('resolves pin permission asynchronously and toggles the canonical pin socket event', async () => {
      currentChannel = { _id: 'ch-1' };
      messages = [
        makeMessage({ _id: 'm-pin', userId: 'u-2' }),
        makeMessage({ _id: 'm-unpin', userId: 'u-2', serverId: 'srv-2', pinned: true }),
      ];
      const emit = vi.fn();
      BridgeRegistry.register('socket', { emit } as never);
      BridgeRegistry.register('getCurrentServer', () => ({ _id: 'srv-1' }));
      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ permissions: PERM_MANAGE_MESSAGES }));
      mountList();

      const pin = () => host.querySelector(`[data-id="m-pin"] [aria-label="${t('pin', 'Sabitle')}"]`);
      await vi.waitFor(() => expect(pin()).toBeTruthy());
      await fireEvent.click(pin()!);
      expect(emit).toHaveBeenCalledWith('message:pin', {
        messageId: 'm-pin', channelId: 'ch-1', serverId: 'srv-1', pinned: true,
      });

      const unpin = host.querySelector(`[data-id="m-unpin"] [aria-label="${t('unpin', 'Sabitlemeyi Kaldır')}"]`)!;
      expect(unpin).toBeTruthy();
      await fireEvent.click(unpin);
      expect(emit).toHaveBeenCalledWith('message:pin', {
        messageId: 'm-unpin', channelId: 'ch-1', serverId: 'srv-2', pinned: false,
      });
    });

    it('opens threads with message content and tolerates non-string content', async () => {
      messages = [
        makeMessage({ _id: 'm-th', userId: 'u-2' }),
        makeMessage({ _id: 'm-th2', userId: 'u-2', content: undefined }),
      ];
      const openThread = vi.fn();
      BridgeRegistry.register('openThread', openThread);
      mountList();

      await fireEvent.click(host.querySelector(`[data-id="m-th"] [aria-label="${t('thread_open')}"]`)!);
      await fireEvent.click(host.querySelector(`[data-id="m-th2"] [aria-label="${t('thread_open')}"]`)!);
      expect(openThread).toHaveBeenCalledWith('m-th', 'Bridge message');
      expect(openThread).toHaveBeenCalledWith('m-th2', '');
    });

    it('reports rejection codes and unverifiable payloads without closing the dialog', async () => {
      messages = [makeMessage({ _id: 'm-rep', userId: 'u-2' })];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      mountList();
      await fireEvent.click(host.querySelector(`[data-id="m-rep"] [aria-label="${t('report_message')}"]`)!);
      const submit = () => host.querySelector<HTMLButtonElement>('.report-dialog .danger-submit')!;
      expect(submit()).toBeTruthy();

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({}, false, 400));
      await fireEvent.click(submit());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(t("ui_bu_mesaj_raporlanamiyor", "Bu mesaj raporlanamıyor."), 'error'));
      expect(host.querySelector('.report-dialog')).toBeTruthy();

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({}, false, 500));
      await fireEvent.click(submit());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(t("ui_rapor_gonderilemedi_tekrar_deneyin", "Rapor gönderilemedi. Tekrar deneyin."), 'error'));

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ reported: false }));
      await fireEvent.click(submit());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(t("ui_rapor_yaniti_dogrulanamadi_tekrar_deneyin", "Rapor yanıtı doğrulanamadı. Tekrar deneyin."), 'error'));
      expect(apiFetch).toHaveBeenCalledWith(`${getAPI()}/api/messages/m-rep/report`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'spam', detail: '' }),
      });
      expect(host.querySelector('.report-dialog')).toBeTruthy();
    });

    it('closes the dialog on an accepted report and distinguishes an already-open report', async () => {
      messages = [makeMessage({ _id: 'm-rep', userId: 'u-2' })];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      mountList();
      const openDialog = () => host.querySelector(`[data-id="m-rep"] [aria-label="${t('report_message')}"]`)!;
      const submit = () => host.querySelector<HTMLButtonElement>('.report-dialog .danger-submit')!;

      vi.mocked(apiFetch).mockRejectedValueOnce(new Error('bağlantı yok'));
      await fireEvent.click(openDialog());
      await fireEvent.click(submit());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_rapor_gonderilemedi_baglantini_kontrol_edip_tekrar_d", "Rapor gönderilemedi. Bağlantını kontrol edip tekrar dene."), 'error'));
      expect(host.querySelector('.report-dialog')).toBeTruthy();

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ reported: true, created: true, id: 'rep-1' }));
      await fireEvent.click(submit());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(t("ui_rapor_moderatorlere_gonderildi", "Rapor moderatörlere gönderildi."), 'success'));
      await vi.waitFor(() => expect(host.querySelector('.report-dialog')).toBeNull());

      vi.mocked(apiFetch).mockResolvedValueOnce(fakeResponse({ reported: true, created: false, id: 'rep-2' }));
      await fireEvent.click(openDialog());
      await fireEvent.click(submit());
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_bu_mesaj_icin_acik_bir_raporun_zaten_var", "Bu mesaj için açık bir raporun zaten var."), 'success'));
      expect(host.querySelector('.report-dialog')).toBeTruthy();
    });

    it('auto-jumps once to the loaded unread boundary and renders the divider', async () => {
      BridgeRegistry.register('getFirstUnreadMessageId', () => 'm-2');
      messages = [makeMessage({ _id: 'm-1' }), makeMessage({ _id: 'm-2', userId: 'u-2' })];
      const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
      mountList();

      expect(host.querySelector('[data-first-unread="m-2"]')).toBeTruthy();
      await Promise.resolve();
      flushSync();
      expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
      expect(host.querySelector('.jump-latest')).toBeTruthy();

      document.dispatchEvent(new CustomEvent('bridge:messages-updated'));
      await Promise.resolve();
      flushSync();
      expect(scroll).toHaveBeenCalledTimes(1);
    });

    it('pages older history until the unread marker appears and keeps the button busy meanwhile', async () => {
      BridgeRegistry.register('getFirstUnreadMessageId', () => 'm-old');
      messages = [makeMessage({ _id: 'm-1' })];
      hasMore = true;
      let prepended = false;
      loadOlder.mockImplementation(async () => {
        if (!prepended) {
          prepended = true;
          messages = [makeMessage({ _id: 'm-old', userId: 'u-9' }), ...messages];
        }
      });
      mountList();
      const button = host.querySelector<HTMLButtonElement>('.jump-first-unread')!;
      expect(button.getAttribute('aria-label')).toBe(t('unread_jump_first'));

      await fireEvent.click(button);
      flushSync();
      expect(button.disabled).toBe(true);
      expect(button.textContent).toContain(t('surface_eski_mesajlar_yukleniyor_ca0b31'));

      const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
      await vi.waitFor(() => expect(scroll).toHaveBeenCalled());
      expect(host.querySelector('[data-first-unread="m-old"]')).toBeTruthy();
      expect(host.querySelector('.jump-latest')).toBeTruthy();
      expect(host.querySelector('.jump-first-unread')).toBeNull();
    });

    it('gives up with a toast when the unread message is gone', async () => {
      BridgeRegistry.register('getFirstUnreadMessageId', () => 'm-gone');
      messages = [makeMessage({ _id: 'm-1' })];
      hasMore = false;
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      mountList();

      await fireEvent.click(host.querySelector('.jump-first-unread')!);
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_ilk_okunmamis_mesaj_artik_mevcut_degil", "İlk okunmamış mesaj artık mevcut değil."), 'info'));
      expect(host.querySelector('.jump-first-unread')).toBeTruthy();
    });

    it('caps one click at ten pages and reports the unread message as older', async () => {
      BridgeRegistry.register('getFirstUnreadMessageId', () => 'm-deep');
      messages = [makeMessage({ _id: 'm-1' })];
      hasMore = true;
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      mountList();

      await fireEvent.click(host.querySelector('.jump-first-unread')!);
      await vi.waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(10));
      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledWith(
        t("ui_ilk_okunmamis_mesaj_daha_eski_500_mesaj_yuklendi_dev", "İlk okunmamış mesaj daha eski. 500 mesaj yüklendi; devam etmek için tekrar deneyin."), 'info'));
    });

    it('ignores a second click while an older-page fetch is in flight', async () => {
      BridgeRegistry.register('getFirstUnreadMessageId', () => 'm-old');
      messages = [makeMessage({ _id: 'm-1' })];
      hasMore = true;
      let resolvePage!: () => void;
      loadOlder.mockReturnValue(new Promise<void>((resolve) => { resolvePage = resolve; }));
      mountList();
      const button = host.querySelector<HTMLButtonElement>('.jump-first-unread')!;

      await fireEvent.click(button);
      flushSync();
      expect(button.disabled).toBe(true);
      await fireEvent.click(button);
      expect(loadOlder).toHaveBeenCalledTimes(1);

      resolvePage();
      await vi.waitFor(() => expect(button.disabled).toBe(false));
    });

    it('shows the offline cache note only while cached messages exist', () => {
      BridgeRegistry.register('getMessagesOffline', () => true);
      messages = [makeMessage({ _id: 'm-1' })];
      mountList();

      const note = host.querySelector('[data-message-cache-state="offline"]');
      expect(note).toBeTruthy();
      expect(note!.textContent).toContain(t('ui_offline_waiting'));

      messages = [];
      document.dispatchEvent(new CustomEvent('bridge:messages-updated'));
      flushSync();
      expect(host.querySelector('[data-message-cache-state="offline"]')).toBeNull();
    });

    it('derives reaction desired-state from the empty identity and reports an oplog failure', async () => {
      // Kullanıcı henüz yüklenmediğinde (getMe → null) panel kimliği boş dizeyle
      // çözer; oplog ise userId olmadığından isteği REDDEDER. Beklenen ürün
      // davranışı: sessiz yayınlama DEĞİL, net bir hata bildirimi.
      me = null;
      messages = [
        makeMessage({ _id: 'm-r1', reactions: { '👍': ['u-2'] } as never }),
        makeMessage({ _id: 'm-r2', reactions: { '👍': 'bozuk' } as never }),
      ];
      const toastFn = vi.fn();
      BridgeRegistry.register('toast', toastFn);
      const emit = vi.fn();
      BridgeRegistry.register('socket', { emit } as never);
      mountList();

      await fireEvent.click(host.querySelector('[data-id="m-r1"] .msg-reaction')!);
      await fireEvent.click(host.querySelector('[data-id="m-r2"] [aria-label="Tepki ekle"]')!);
      flushSync();
      await fireEvent.click(host.querySelector('[data-id="m-r2"] .msg-emoji-row button')!);

      await vi.waitFor(() => expect(toastFn).toHaveBeenCalledTimes(2));
      const failure = t('mutation_connection_failed', 'İşlem tamamlanamadı. Bağlantını kontrol edip tekrar dene.');
      expect(toastFn).toHaveBeenNthCalledWith(1, failure, 'error', undefined);
      expect(toastFn).toHaveBeenNthCalledWith(2, failure, 'error', undefined);
      expect(emit).not.toHaveBeenCalled();
    });

    it('uses instant scrolling and short highlight timing under reduced motion', async () => {
      Object.defineProperty(globalThis, 'matchMedia', {
        configurable: true,
        value: vi.fn(() => ({ matches: true })),
      });
      messages = [makeMessage({ _id: 'm-1' })];
      mountList();
      const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

      BridgeRegistry.call('jumpToMessage', 'm-1');
      const article = host.querySelector('[data-id="m-1"]')!;
      expect(scroll).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' });
      expect(article).toHaveClass('msg-jump-highlight');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(article).not.toHaveClass('msg-jump-highlight');
    });

    it('resolves the save destination from the selected channel when the message has none', async () => {
      messages = [makeMessage({ _id: 'm-s', userId: 'u-2', channelId: undefined })];
      const save = vi.fn();
      BridgeRegistry.register('saveForLater', save);
      mountList();

      await fireEvent.click(host.querySelector(`[data-id="m-s"] [aria-label="${t('msg_action_save')}"]`)!);
      expect(save).toHaveBeenCalledWith({ destinationType: 'channel', destinationId: 'ch-1', messageId: 'm-s' });
    });
  });
});
