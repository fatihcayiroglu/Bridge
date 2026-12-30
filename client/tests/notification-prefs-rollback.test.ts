// client/tests/notification-prefs-rollback.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// NotificationPrefsPanel.svelte — İYİMSER YAZMANIN GERİ ALINMASI VE KİLİT
// ════════════════════════════════════════════════════════════════════════════
// Panel iyimser yazar: kullanıcı bir düzeye basar, arayüz HEMEN değişir, istek
// arkadan gider. Bu tasarımda tek kritik davranış, başarısız yazmanın GERİ
// ALINMASIDIR. Alınmazsa kullanıcı bir kanalı sustururken sustur*ama*mış olur
// ve bunu ancak mesajları kaçırdığında fark eder — ya da tam tersi.
//
// İkinci kritik davranış, TEK UÇUŞ kilididir (`busyKey`): iki eşzamanlı yazma
// birbirinin geri alma anlık görüntüsünü bozar ve sonuç, hangi isteğin önce
// döndüğüne bağlı olarak rastgele olurdu.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/svelte';

const registryMap: Record<string, unknown> = {};

vi.mock('../js/core/bridge-registry.js', () => ({
  BridgeRegistry: {
    register: (k: string, fn: unknown) => { registryMap[k] = fn; },
    unregister: (k: string) => { delete registryMap[k]; },
    has: (k: string) => k in registryMap,
    get: (k: string) => registryMap[k],
    call: (k: string, ...a: unknown[]) => {
      const v = registryMap[k];
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown)(...a) : v;
    },
  },
}));
vi.mock('../js/core/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../js/core/a11y/focusTrap.ts', () => ({ focusTrap: () => ({ destroy() {} }) }));

import NotificationPrefsPanel from '../js/core/NotificationPrefsPanel.svelte';

const ok = (body: unknown = {}) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const fail = (status = 500) => ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

const CHANNELS = [
  { _id: 'c1', name: 'genel', type: 'text' },
  { _id: 'c2', type: 'text' },            // adsız kanal
  { _id: 'v1', name: 'Sesli', type: 'voice' },
  { name: 'kimliksiz', type: 'text' },     // kimliksiz satır
];

async function openPanel(): Promise<HTMLElement> {
  render(NotificationPrefsPanel);
  (registryMap.showNotificationPrefsPanel as () => void)();
  await waitFor(() => expect(document.querySelector('.np-panel')).toBeTruthy());
  return document.querySelector<HTMLElement>('.np-panel')!;
}
const rows = () => [...document.querySelectorAll<HTMLElement>('.np-channel')];
const errorText = () => document.querySelector('.np-error')?.textContent?.trim()
  ?? document.querySelector('[role="alert"]')?.textContent?.trim() ?? '';

beforeEach(() => {
  for (const key of Object.keys(registryMap)) delete registryMap[key];
  document.body.innerHTML = '';
  vi.clearAllMocks();
});
afterEach(() => cleanup());

describe('panel prerequisites', () => {
  it('explains that a server must be selected instead of showing an empty panel', async () => {
    registryMap.apiFetch = vi.fn();
    registryMap.getCurrentServer = () => null;
    await openPanel();
    await waitFor(() => expect(document.body.textContent).toContain('önce bir sunucu seçin'));
    expect(registryMap.apiFetch).not.toHaveBeenCalled();
  });

  it('explains that settings cannot load when no API client is registered', async () => {
    registryMap.getCurrentServer = () => ({ _id: 's1', name: 'Takım' });
    registryMap.getCurrentServerChannels = () => CHANNELS;
    await openPanel();
    await waitFor(() => expect(document.body.textContent).toContain('şu anda yüklenemiyor'));
  });

  it('surfaces a load failure without leaving a half-rendered list', async () => {
    registryMap.apiFetch = vi.fn(async () => fail(503));
    registryMap.getCurrentServer = () => ({ _id: 's1', name: 'Takım' });
    registryMap.getCurrentServerChannels = () => CHANNELS;
    await openPanel();
    await waitFor(() => expect(document.body.textContent).toContain('yüklenemedi'));
  });

  it('says so plainly when the server exposes no configurable text channel', async () => {
    registryMap.apiFetch = vi.fn(async () => ok({ serverLevel: 'default', channels: [] }));
    registryMap.getCurrentServer = () => ({ _id: 's1', name: 'Takım' });
    registryMap.getCurrentServerChannels = () => [{ _id: 'v1', name: 'Sesli', type: 'voice' }];
    await openPanel();
    await waitFor(() => expect(document.body.textContent).toContain('ayarlanabilir metin kanalı yok'));
  });

  it('treats a channel row without an explicit type as a text channel and labels a nameless one', async () => {
    registryMap.apiFetch = vi.fn(async () => ok({ serverLevel: 'default', channels: [] }));
    registryMap.getCurrentServer = () => ({ _id: 's1', name: 'Takım' });
    registryMap.getCurrentServerChannels = () => [{ _id: 'c9' }, ...CHANNELS];
    await openPanel();
    await waitFor(() => expect(rows().length).toBe(3));
    const names = rows().map(row => row.querySelector('.np-channel-name')?.textContent);
    expect(names).toEqual(['#kanal', '#genel', '#kanal']);
  });

  it('falls back to an empty channel list when the registry provides none', async () => {
    registryMap.apiFetch = vi.fn(async () => ok({ serverLevel: 'default', channels: [] }));
    registryMap.getCurrentServer = () => ({ _id: 's1', name: 'Takım' });
    await openPanel();
    await waitFor(() => expect(document.body.textContent).toContain('ayarlanabilir metin kanalı yok'));
  });
});

describe('optimistic writes roll back on failure', () => {
  async function panelWithPrefs(apiImpl: (url: string, init?: RequestInit) => Promise<Response>) {
    registryMap.apiFetch = vi.fn(apiImpl);
    registryMap.getCurrentServer = () => ({ _id: 's1', name: 'Takım' });
    registryMap.getCurrentServerChannels = () => CHANNELS;
    await openPanel();
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
  }

  it('restores the previous server level when the write fails', async () => {
    let saveFails = false;
    await panelWithPrefs(async (_url, init) => {
      if (!init) return ok({ serverLevel: 'mentions', channels: [] });
      return saveFails ? fail(500) : ok();
    });

    const serverLevels = [...document.querySelectorAll<HTMLButtonElement>('.np-section:first-of-type .np-level')];
    expect(serverLevels.length).toBeGreaterThan(0);
    saveFails = true;
    const before = serverLevels.findIndex(button => button.classList.contains('active'));
    serverLevels[serverLevels.length - 1]!.click();
    await waitFor(() => expect(errorText() || document.body.textContent).toContain('kaydedilemedi'));
    const after = [...document.querySelectorAll<HTMLButtonElement>('.np-section:first-of-type .np-level')]
      .findIndex(button => button.classList.contains('active'));
    expect(after).toBe(before);
  });

  it('restores a previously stored channel preference when the write fails', async () => {
    let saveFails = false;
    await panelWithPrefs(async (_url, init) => {
      if (!init) return ok({ serverLevel: 'default', channels: [{ channelId: 'c1', level: 'mentions', muteUntil: null }] });
      return saveFails ? fail(500) : ok();
    });
    const row = rows()[0]!;
    expect(row.querySelector('.np-tag')?.textContent).toBeTruthy();

    saveFails = true;
    const levels = [...row.querySelectorAll<HTMLButtonElement>('.np-level-compact')];
    levels[levels.length - 1]!.click();
    await waitFor(() => expect(document.body.textContent).toContain('kaydedilemedi'));
    const checked = [...rows()[0]!.querySelectorAll<HTMLButtonElement>('.np-level-compact')]
      .find(button => button.getAttribute('aria-checked') === 'true');
    expect(checked!.textContent).toBe(levels.find(l => l.getAttribute('aria-checked') === 'true')!.textContent);
  });

  it('removes an optimistic row entirely when the channel had no stored preference', async () => {
    let saveFails = false;
    await panelWithPrefs(async (_url, init) => {
      if (!init) return ok({ serverLevel: 'default', channels: [] });
      return saveFails ? fail(500) : ok();
    });
    saveFails = true;
    const row = rows()[0]!;
    [...row.querySelectorAll<HTMLButtonElement>('.np-level-compact')].at(-1)!.click();
    await waitFor(() => expect(document.body.textContent).toContain('kaydedilemedi'));
    // Geri alma, satırı kaydedilmemiş bir "override" olarak bırakmaz.
    expect(rows()[0]!.querySelector('.np-tag')).toBeNull();
  });

  it('restores the preference when a reset to default fails', async () => {
    let resetFails = false;
    await panelWithPrefs(async (_url, init) => {
      if (!init) return ok({ serverLevel: 'default', channels: [{ channelId: 'c1', level: 'mute', muteUntil: null }] });
      return resetFails ? fail(500) : ok();
    });
    resetFails = true;
    (rows()[0]!.querySelector('.np-reset') as HTMLButtonElement).click();
    await waitFor(() => expect(document.body.textContent).toContain('sıfırlanamadı'));
    expect(rows()[0]!.querySelector('.np-tag')).not.toBeNull();
  });

  it('shows an expired snooze honestly and lets the user re-arm it', async () => {
    const calls: RequestInit[] = [];
    await panelWithPrefs(async (_url, init) => {
      if (!init) return ok({ serverLevel: 'default', channels: [{ channelId: 'c1', level: 'mute', muteUntil: Date.now() - 1_000 }] });
      calls.push(init);
      return ok();
    });
    await waitFor(() => expect(document.body.textContent).toContain('Erteleme süresi doldu'));

    (document.querySelector('.np-snooze-btn') as HTMLButtonElement).click();
    await waitFor(() => expect(calls.length).toBe(1));
    expect(JSON.parse(String(calls[0]!.body)).muteUntil).toEqual(expect.any(Number));
    await waitFor(() => expect(document.body.textContent).not.toContain('Erteleme süresi doldu'));
  });

  it('locks every control while a write is in flight so two writes cannot race', async () => {
    let releaseSave!: (value: Response) => void;
    await panelWithPrefs(async (_url, init) => {
      if (!init) return ok({ serverLevel: 'default', channels: [] });
      return new Promise<Response>(resolve => { releaseSave = resolve; });
    });
    const row = rows()[0]!;
    const levels = [...row.querySelectorAll<HTMLButtonElement>('.np-level-compact')];
    levels.at(-1)!.click();
    await waitFor(() => expect(rows()[0]!.classList.contains('busy')).toBe(true));

    for (const button of rows()[0]!.querySelectorAll<HTMLButtonElement>('button')) {
      expect(button.disabled).toBe(true);
    }
    releaseSave(ok());
    await waitFor(() => expect(rows()[0]!.classList.contains('busy')).toBe(false));
    expect((registryMap.apiFetch as ReturnType<typeof vi.fn>).mock.calls.filter(
      call => Boolean(call[1]),
    )).toHaveLength(1);
  });
});

describe('watch words, the server level and saved changes', () => {
  let saved: Array<{ url: string; body: unknown }>;
  let failWords: boolean;
  async function panel(start: Record<string, unknown> = {}): Promise<void> {
    saved = []; failWords = false;
    registryMap.apiFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (!init) return ok({ serverLevel: 'default', channels: [], watchWords: [], ...start });
      const body = init.body ? JSON.parse(String(init.body)) : null;
      saved.push({ url, body });
      if (url.endsWith('/keywords')) return failWords ? fail(500) : ok({ watchWords: body.keywords });
      return ok();
    });
    registryMap.getCurrentServer = () => ({ _id: 's1', name: '' });
    registryMap.getCurrentServerChannels = () => CHANNELS;
    await openPanel();
    await waitFor(() => expect(document.querySelector('.np-watch-entry input')).toBeTruthy());
  }
  const input = () => document.querySelector<HTMLInputElement>('.np-watch-entry input')!;
  const addButton = () => document.querySelector<HTMLButtonElement>('.np-watch-add')!;
  const watchError = () => document.querySelector('.np-watch-error')?.textContent ?? '';
  async function type(value: string): Promise<void> {
    input().value = value;
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => expect(input().value).toBe(value));
  }

  it('adds a word with Enter or the button, refuses a word that is no word or is there already, and takes one away', async () => {
    await panel();
    expect(document.querySelector('#np-title')?.textContent).toBeTruthy();
    expect(document.querySelector('.np-watch-empty')).not.toBeNull();
    await type('  Deploy  ');
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(saved).toHaveLength(0);
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await waitFor(() => expect(saved.at(-1)).toEqual({ url: '/api/notification-prefs/keywords', body: { serverId: 's1', keywords: ['deploy'] } }));
    await waitFor(() => expect(document.querySelector('.np-watch-chip')?.textContent).toContain('deploy'));
    await type('deploy');
    addButton().click();
    await waitFor(() => expect(watchError()).toBeTruthy());
    await type('a b');
    addButton().click();
    await waitFor(() => expect(watchError()).not.toBe(''));
    expect(saved).toHaveLength(1);
    (document.querySelector('.np-watch-chip button') as HTMLButtonElement).click();
    await waitFor(() => expect(saved.at(-1)?.body).toEqual({ serverId: 's1', keywords: [] }));
    await waitFor(() => expect(document.querySelector('.np-watch-empty')).not.toBeNull());
  });

  it('keeps the words it had when saving them fails, and stops at ten', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `word${i}`);
    await panel({ watchWords: ten.slice(0, 9) });
    failWords = true;
    await type('word9');
    addButton().click();
    await waitFor(() => expect(watchError()).toBeTruthy());
    expect(document.querySelectorAll('.np-watch-chip')).toHaveLength(9);
    failWords = false;
    await type('word9');
    addButton().click();
    await waitFor(() => expect(document.querySelectorAll('.np-watch-chip')).toHaveLength(10));
    expect(input().disabled).toBe(true);
  });

  it('saves a server level and a muted server with its snooze, and a channel and its reset', async () => {
    await panel({ channels: [{ channelId: 'c1', level: 'mentions', muteUntil: null }] });
    const serverLevels = () => [...document.querySelectorAll<HTMLButtonElement>('.np-section:first-of-type .np-level')];
    serverLevels().at(-1)!.click();
    await waitFor(() => expect(saved.at(-1)?.url).toBe('/api/notification-prefs/server'));
    await waitFor(() => expect(document.querySelector('.np-server-snooze')).not.toBeNull());
    (document.querySelector('.np-server-snooze .np-snooze-btn') as HTMLButtonElement).click();
    await waitFor(() => expect(saved.at(-1)?.body).toMatchObject({ serverId: 's1', level: 'mute', muteUntil: expect.any(Number) }));
    await waitFor(() => expect(serverLevels()[0]!.disabled).toBe(false));
    rows()[0]!.querySelectorAll<HTMLButtonElement>('.np-level-compact')[0]!.click();
    await waitFor(() => expect(saved.at(-1)).toEqual({ url: '/api/notification-prefs', body: { channelId: 'c1', level: 'all', muteUntil: null } }));
    await waitFor(() => expect(rows()[0]!.querySelector<HTMLButtonElement>('.np-reset')?.disabled).toBe(false));
    rows()[0]!.querySelector<HTMLButtonElement>('.np-reset')!.click();
    await waitFor(() => expect(saved.at(-1)?.url).toBe('/api/notification-prefs/c1'));
    await waitFor(() => expect(rows()[0]!.querySelector('.np-tag')).toBeNull());
    // The second channel has no name; what was said about it names it as a channel.
    rows()[1]!.querySelectorAll<HTMLButtonElement>('.np-level-compact')[1]!.click();
    await waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toContain(': '));
  });

  it('closes with Escape, with the button and outside it, and opens again', async () => {
    await panel();
    document.querySelector('.np-panel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(document.querySelector('.np-panel')).not.toBeNull();
    document.querySelector('.np-panel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => expect(document.querySelector('.np-panel')).toBeNull());
    (registryMap.openNotificationPrefs as () => void)();
    await waitFor(() => expect(document.querySelector('.np-panel')).not.toBeNull());
    (document.querySelector('.np-close') as HTMLButtonElement).click();
    await waitFor(() => expect(document.querySelector('.np-panel')).toBeNull());
    (registryMap.showNotificationPrefsPanel as () => void)();
    await waitFor(() => expect(document.querySelector('.np-overlay')).not.toBeNull());
    (document.querySelector('.np-overlay') as HTMLElement).click();
    await waitFor(() => expect(document.querySelector('.np-panel')).toBeNull());
    (registryMap.showNotificationPrefsPanel as () => void)();
    await waitFor(() => expect(document.querySelector('.np-panel')).not.toBeNull());
    (registryMap.hideNotificationPrefsPanel as () => void)();
    await waitFor(() => expect(document.querySelector('.np-panel')).toBeNull());
  });
});
