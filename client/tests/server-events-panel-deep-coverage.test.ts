// client/tests/server-events-panel-deep-coverage.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// ServerEventsPanel — YETKİ SINIRI, ZAMAN DOĞRULAMA VE SAYFALAMA
// ════════════════════════════════════════════════════════════════════════════
//
// Etkinlik paneli hem OKUR hem YAZAR ve yazma yetkisini SUNUCUDAN sorar.
// Hiç ölçülmemiş 248 dalın taşıdığı riskler:
//
//   · YETKİ — "yönet" düğmeleri yalnız gerçekten yetkisi olana görünmelidir.
//     Yetki sorgusu BAŞARISIZ olursa yetki VARSAYILMAZ (fail-closed).
//   · ZAMAN — bitiş başlangıçtan önce olamaz; geçersiz tarih sessizce
//     "şimdi"ye dönüşmemelidir. Sunucuya her zaman ISO gönderilir.
//   · SAYFALAMA — "daha fazla" ikinci sayfayı EKLER, mevcut listeyi ezmez ve
//     aynı kaydı iki kez göstermez.
//   · YARIŞ — sunucu değiştirildiyse geciken yanıt listeyi kirletmemelidir.
//   · SİLME — ürün diyaloğu onaylanmadan istek gitmez.
//   · BOZUK SATIR — başlıksız/zamansız kayıt RENDER EDİLMEZ.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import ServerEventsPanel from '../js/core/ServerEventsPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';

function response(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

const OWNED_KEYS = ['apiFetch', 'socket', 'currentServer', 'openServerEvents', 'closeServerEvents', 'navigateToChannel', 'getAvailableServers'];
const ADMINISTRATOR = 1 << 30;
const MANAGE_SERVER = 1 << 3;
const SRV = 'srv-1';

let apiFetch: ReturnType<typeof vi.fn>;
let socketOff: ReturnType<typeof vi.fn>;
let socketHandlers: Map<string, Array<(payload: unknown) => void>>;
let permissions = 0;

function installSocket(): void {
  const handlers = new Map<string, Array<(payload: unknown) => void>>();
  const offSpy = vi.fn();
  socketHandlers = handlers;
  socketOff = offSpy;
  BridgeRegistry.register('socket', {
    on(event: string, handler: (payload: unknown) => void) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    off: (...args: unknown[]) => offSpy(...args),
  } as never);
}

function emit(event: string): void {
  for (const handler of socketHandlers.get(event) ?? []) handler(null);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) { await tick(); await Promise.resolve(); }
}

const eventRow = (over: Record<string, unknown> = {}) => ({
  id: 'ev-1', title: 'Sürüm partisi', description: 'kutlama', location: 'Kadıköy',
  starts_at: '2026-10-01T18:00:00.000Z', ends_at: '2026-10-01T21:00:00.000Z',
  status: 'scheduled', rsvp_count: 4, my_rsvp: null, channel_id: 'ch-1', ...over,
});

function makeApi(list: unknown[] = [eventRow()], total = 1) {
  return vi.fn(async (url: string) => {
    if (url.includes('/me/permissions')) return response({ permissions });
    if (url.includes('/events')) return response({ events: list, total });
    return response({});
  });
}

const panel = () => document.querySelector('.events-panel');
const errorText = () => document.querySelector('.events-error')?.textContent ?? '';
const cards = () => [...document.querySelectorAll('.event-card')];
const filterButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.events-toolbar button')];
const createBox = () => document.querySelector('.create-box');
const createToggle = () => document.querySelector<HTMLButtonElement>('.header-actions .primary');

async function openPanel(): Promise<void> {
  BridgeRegistry.call('openServerEvents');
  await waitFor(() => expect(panel()).not.toBeNull());
  await flush();
}

it('opens the linked channel of a discovered event through authorized community navigation', async () => {
  const community = { _id: 'neighbor', name: 'Neighbor Community' };
  const linkedEvent = eventRow({ server_id: community._id });
  const navigate = vi.fn(async () => true);
  BridgeRegistry.register('navigateToChannel', navigate);
  BridgeRegistry.register('getAvailableServers', () => [community]);
  apiFetch.mockImplementation(async (url: string) => {
    if (url.includes('/me/permissions')) return response({ permissions });
    if (url === '/api/servers/events/upcoming?limit=50') return response({ events: [linkedEvent] });
    if (url === '/api/servers/neighbor/events/ev-1') return response({ event: linkedEvent });
    return response({ events: [], total: 0 });
  });

  render(ServerEventsPanel);
  await openPanel();
  filterButtons().find(button => button.dataset.testid === 'event-filter-communities')!.click();
  await waitFor(() => expect(cards()).toHaveLength(1));
  cards()[0].querySelector<HTMLButtonElement>('[data-testid="event-open-channel"]')!.click();

  await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('ch-1', undefined, community));
  await waitFor(() => expect(panel()).toBeNull());
});

it.each([403, 404, 200])('keeps the panel open when the event channel is revoked or replaced (%i)', async (status) => {
  const navigate = vi.fn(async () => true);
  BridgeRegistry.register('navigateToChannel', navigate);
  apiFetch.mockImplementation(async (url: string) => {
    if (url === '/api/servers/srv-1/events/ev-1') return response({ event: eventRow({ channel_id: 'other' }) }, status);
    if (url.includes('/me/permissions')) return response({ permissions });
    return response({ events: [eventRow()], total: 1 });
  });

  render(ServerEventsPanel);
  await openPanel();
  cards()[0].querySelector<HTMLButtonElement>('[data-testid="event-open-channel"]')!.click();

  await waitFor(() => expect(errorText()).not.toBe(''));
  expect(navigate).not.toHaveBeenCalled();
  expect(panel()).not.toBeNull();
});

it('labels events scheduled for a voice-channel activity and ignores unknown activities (migration 105)', async () => {
  apiFetch = makeApi([
    eventRow({ id: 'ev-chess', activity: 'chess' }),
    eventRow({ id: 'ev-watch', activity: 'watch-together' }),
    eventRow({ id: 'ev-draw', activity: 'draw-together' }),
    eventRow({ id: 'ev-unknown', activity: 'trivia' }),
    eventRow({ id: 'ev-plain' }),
  ], 5);
  BridgeRegistry.register('apiFetch', apiFetch as never);
  render(ServerEventsPanel);
  await openPanel();
  await waitFor(() => expect(cards()).toHaveLength(5));
  const badges = cards().map((card) => card.querySelector<HTMLElement>('[data-testid="event-activity"]'));
  expect(badges.map((badge) => badge?.dataset.activity ?? null)).toEqual(['chess', 'watch-together', 'draw-together', null, null]);
  const labels = badges.slice(0, 3).map((badge) => badge!.textContent!.trim());
  expect(labels.every((label) => label.length > 0)).toBe(true);
  expect(new Set(labels).size).toBe(3);
});

async function chooseProductDialog(action: 'confirm' | 'cancel'): Promise<void> {
  await flush();
  const button = document.querySelector<HTMLButtonElement>(`[data-product-dialog-action="${action}"]`);
  if (!button) throw new Error(`ürün diyaloğu ${action} düğmesi yok`);
  button.click();
  await flush();
}

beforeEach(() => {
  permissions = 0;
  apiFetch = makeApi();
  BridgeRegistry.register('apiFetch', apiFetch as never);
  BridgeRegistry.register('currentServer', (() => ({ _id: SRV, name: 'Bridge Sunucusu' })) as never);
  installSocket();
});

it('shows cross-community occurrences, keeps editing scoped and routes RSVP to the event community', async () => {
  permissions = MANAGE_SERVER;
  const next = '2027-01-31T18:00:00.000Z';
  apiFetch.mockImplementation(async (url: string) => {
    if (url.includes('/me/permissions')) return response({ permissions });
    if (url === '/api/servers/events/upcoming?limit=50') return response({
      events: [eventRow({ server_id: 'neighbor', server_name: 'Neighbor Community', next_occurrence_at: next })],
      truncatedServers: true,
    });
    return response({ events: [], total: 0 });
  });
  render(ServerEventsPanel);
  await openPanel();
  const discoveryButton = filterButtons().find(button => button.dataset.testid === 'event-filter-communities');
  expect(discoveryButton).toBeDefined();
  discoveryButton!.click();
  await waitFor(() => expect(cards()).toHaveLength(1));
  expect(cards()[0].textContent).toContain('Neighbor Community');
  expect(cards()[0].querySelector('time')?.dateTime).toBe(next);
  expect(cards()[0].querySelector('.event-manage')).toBeNull();
  expect(createToggle()).toBeNull();
  expect(panel()?.querySelector('[data-testid="events-truncated"]')).not.toBeNull();
  cards()[0].querySelector<HTMLButtonElement>('.rsvp-actions button')!.click();
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/servers/neighbor/events/ev-1/rsvp', expect.objectContaining({ method: 'POST' })));
});

it('lets a manager invite a member and reports only the authoritative result', async () => {
  permissions = MANAGE_SERVER;
  apiFetch.mockImplementation(async (url: string) => {
    if (url.includes('/me/permissions')) return response({ permissions });
    if (url.endsWith('/invitations')) return response({ created: true }, 201);
    return response({ events: [eventRow()], total: 1 });
  });
  render(ServerEventsPanel);
  await openPanel();
  document.querySelector<HTMLButtonElement>('.event-manage button[aria-expanded]')!.click();
  await flush();
  const form = document.querySelector<HTMLFormElement>('.event-invitation')!;
  await fireEvent.input(form.querySelector('input')!, { target: { value: '  teammate  ' } });
  await fireEvent.submit(form);
  await waitFor(() => expect(form.querySelector('[role="status"]')?.textContent).toBe(t('event_invitation_sent')));
  expect(apiFetch).toHaveBeenCalledWith('/api/servers/srv-1/events/ev-1/invitations', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ username: 'teammate' }),
  }));
});

it.each(['accepted', 'declined'] as const)('commits the recipient choice %s through the event community', async (status) => {
  let pending = true;
  apiFetch.mockImplementation(async (url: string) => {
    if (url.includes('/me/permissions')) return response({ permissions: 0 });
    if (url.endsWith('/invitations/me')) { pending = false; return response({ ok: true, status }); }
    if (url.includes('/events/upcoming')) return response({ events: [eventRow({
      server_id: 'neighbor', my_invitation: pending ? 'pending' : status,
    })] });
    return response({ events: [], total: 0 });
  });
  render(ServerEventsPanel);
  await openPanel();
  filterButtons().find(button => button.dataset.testid === 'event-filter-communities')!.click();
  const invitation = () => cards()[0]?.querySelector('[role="group"]');
  await waitFor(() => expect(invitation()).toBeTruthy());
  invitation()!.querySelectorAll<HTMLButtonElement>('button')[status === 'accepted' ? 0 : 1].click();
  await waitFor(() => expect(invitation()).toBeFalsy());
  expect(apiFetch).toHaveBeenCalledWith('/api/servers/neighbor/events/ev-1/invitations/me', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ status }),
  }));
});

afterEach(() => {
  cleanup();
  for (const key of OWNED_KEYS) BridgeRegistry.unregister(key);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — açılış', () => {
  it('sunucu seçili değilse panel AÇILMAZ', async () => {
    BridgeRegistry.register('currentServer', (() => null) as never);
    render(ServerEventsPanel);

    BridgeRegistry.call('openServerEvents');
    await flush();

    expect(panel()).toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('sunucu sahibi ÇÖKERSE panel açılmaz', async () => {
    BridgeRegistry.register('currentServer', (() => { throw new Error('registry down'); }) as never);
    render(ServerEventsPanel);

    BridgeRegistry.call('openServerEvents');
    await flush();

    expect(panel()).toBeNull();
  });

  it('YAKLAŞAN filtresiyle açılır ve sunucu adını gösterir', async () => {
    render(ServerEventsPanel);
    await openPanel();

    expect(document.getElementById('events-title')?.textContent).toBe('Bridge Sunucusu');
    expect(apiFetch.mock.calls[0]![0]).toBe(`/api/servers/${SRV}/events?filter=upcoming&limit=20&offset=0`);
    expect(cards()).toHaveLength(1);
  });

  it('adı olmayan sunucu için yedek başlık kullanılır ve kimlik KAÇIRILIR', async () => {
    BridgeRegistry.register('currentServer', (() => ({ _id: 'srv/slash' })) as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(document.getElementById('events-title')?.textContent).toBe(t('cp_category_server'));
    expect(apiFetch.mock.calls[0]![0]).toContain('/api/servers/srv%2Fslash/events');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — liste ve bozuk satırlar', () => {
  it('bozuk kayıtlar RENDER EDİLMEZ', async () => {
    apiFetch = makeApi([
      null, 'metin', [], {},
      eventRow({ id: '' }),
      eventRow({ title: '' }),
      eventRow({ id: 'ev-bozuk-zaman', starts_at: 'yarın' }),
      eventRow(),
    ], 8);
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.textContent).toContain('Sürüm partisi');
  });

  it('negatif/bozuk katılım sayısı SIFIRA indirilir, geçersiz yanıt NULL olur', async () => {
    apiFetch = makeApi([eventRow({ rsvp_count: -9, my_rsvp: 'belki' })]);
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(cards()[0]!.querySelector('.event-count')?.textContent)
      .toBe(t('ui_person_count', undefined, { count: 0 }));
    const pressed = [...cards()[0]!.querySelectorAll('.rsvp-actions button')]
      .filter(button => button.getAttribute('aria-pressed') === 'true');
    expect(pressed).toHaveLength(0);
  });

  it('bitişi olmayan etkinlikte tek zaman gösterilir', async () => {
    apiFetch = makeApi([eventRow({ ends_at: null, description: '', location: '' })]);
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(cards()[0]!.querySelector('.event-head p')?.textContent).not.toContain('–');
    expect(cards()[0]!.querySelector('.description')).toBeNull();
    expect(cards()[0]!.querySelector('.location')).toBeNull();
  });

  it('dizi olmayan gövde boş listeye indirgenir', async () => {
    apiFetch = makeApi(undefined as unknown as unknown[], 0);
    apiFetch = vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions: 0 });
      return response({ events: { rows: [] }, total: 'çok' });
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(cards()).toHaveLength(0);
    expect(document.querySelector('.events-state')?.textContent)
      .toBe(t('markup_bu_filtrede_etkinlik_yok_c0575a5'));
  });

  it.each([
    [403, () => t('ui_bu_etkinlige_erisimin_yok')],
    [404, () => t('ui_etkinlik_artik_bulunamiyor')],
    [429, () => t('ui_cok_hizli_islem_yapiliyor_biraz_sonra_tekrar_dene')],
    [500, () => t('ui_etkinlikler_yuklenemedi')],
  ])('yükleme %i durumunda doğru metni gösterir', async (status, expected) => {
    apiFetch = vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions: 0 });
      return response({ error: 'GIZLI-SUNUCU-AYRINTISI' }, status);
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(errorText()).toBe(expected());
    expect(errorText()).not.toContain('GIZLI-SUNUCU-AYRINTISI');
    expect(cards()).toHaveLength(0);
  });

  it('taşıma hatası paneli çökertmez', async () => {
    apiFetch = vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions: 0 });
      throw new Error('offline');
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(errorText()).toBe(t('ui_etkinlikler_yuklenemedi'));
    expect(panel()).not.toBeNull();
  });

  it('filtre değiştirmek listeyi YENİDEN yükler', async () => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockClear();

    filterButtons()[1]!.click();
    await flush();
    expect(apiFetch.mock.calls[0]![0]).toContain('filter=past');

    filterButtons()[2]!.click();
    await flush();
    expect(apiFetch.mock.calls[1]![0]).toContain('filter=all');
    expect(filterButtons()[2]!.getAttribute('aria-pressed')).toBe('true');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — sayfalama', () => {
  it('DAHA FAZLA ikinci sayfayı ekler ve yinelenenleri atar', async () => {
    let call = 0;
    apiFetch = vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions: 0 });
      call += 1;
      if (call === 1) return response({ events: [eventRow({ id: 'ev-1' })], total: 3 });
      return response({ events: [eventRow({ id: 'ev-1' }), eventRow({ id: 'ev-2' })], total: 3 });
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    const more = document.querySelector<HTMLButtonElement>('.load-more')!;
    expect(more).not.toBeNull();

    more.click();
    await flush();

    expect(apiFetch.mock.calls.at(-1)![0]).toContain('offset=1');
    expect(cards()).toHaveLength(2);
  });

  it('toplam sayı listeden küçükse DAHA FAZLA gösterilmez', async () => {
    apiFetch = vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions: 0 });
      return response({ events: [eventRow(), eventRow({ id: 'ev-2' })], total: 0 });
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(cards()).toHaveLength(2);
    expect(document.querySelector('.load-more')).toBeNull();
  });

  it('panel KAPANDIYSA geciken sayfa listeye YAZILMAZ', async () => {
    let release: (value: Response) => void = () => {};
    apiFetch = vi.fn((url: string) => {
      if (url.includes('/me/permissions')) return Promise.resolve(response({ permissions: 0 }));
      return new Promise<Response>(resolve => { release = resolve; });
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);

    BridgeRegistry.call('openServerEvents');
    await flush();
    BridgeRegistry.call('closeServerEvents');
    await flush();

    release(response({ events: [eventRow()], total: 1 }));
    await flush();

    expect(panel()).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — yönetim yetkisi', () => {
  it('yetkisiz kullanıcıda yönet düğmeleri GÖRÜNMEZ', async () => {
    render(ServerEventsPanel);
    await openPanel();

    expect(createToggle()).toBeNull();
    expect(document.querySelector('.event-manage')).toBeNull();
  });

  it.each([
    ['ADMINISTRATOR', ADMINISTRATOR],
    ['MANAGE_SERVER', MANAGE_SERVER],
  ])('%s biti yönetim açar', async (_label, bits) => {
    permissions = bits;
    render(ServerEventsPanel);
    await openPanel();

    expect(createToggle()).not.toBeNull();
    expect(document.querySelector('.event-manage')).not.toBeNull();
  });

  it('ilgisiz izin bitleri yönetim AÇMAZ', async () => {
    permissions = 1 << 5;
    render(ServerEventsPanel);
    await openPanel();

    expect(createToggle()).toBeNull();
  });

  it.each([
    ['yetki sorgusu reddedilirse', () => vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ error: 'x' }, 403);
      return response({ events: [eventRow()], total: 1 });
    })],
    ['yetki sorgusu PATLARSA', () => vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) throw new Error('offline');
      return response({ events: [eventRow()], total: 1 });
    })],
  ])('%s yönetim KAPALI kalır (fail-closed)', async (_label, factory) => {
    apiFetch = factory();
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();

    expect(createToggle()).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — oluşturma ve düzenleme', () => {
  const fill = async (values: Record<string, string>) => {
    const box = createBox()!;
    const inputs = [...box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')];
    const [titleInput, descriptionInput, locationInput, startInput, endInput] = inputs;
    const map: Array<[HTMLInputElement | HTMLTextAreaElement | undefined, string | undefined]> = [
      [titleInput, values.title], [descriptionInput, values.description], [locationInput, values.location],
      [startInput, values.startsAt], [endInput, values.endsAt],
    ];
    for (const [element, value] of map) {
      if (element && value !== undefined) await fireEvent.input(element, { target: { value } });
    }
    await flush();
  };

  const submit = async () => {
    document.querySelector<HTMLButtonElement>('.create-actions .primary')!.click();
    await flush();
  };

  beforeEach(() => { permissions = ADMINISTRATOR; });

  it('oluşturma kutusu açılıp KAPANABİLİR', async () => {
    render(ServerEventsPanel);
    await openPanel();

    expect(createBox()).toBeNull();
    createToggle()!.click();
    await flush();
    expect(createBox()).not.toBeNull();

    createToggle()!.click();
    await flush();
    expect(createBox()).toBeNull();
  });

  it.each([
    ['ad boşsa', { title: '   ', startsAt: '2026-10-01T18:00' }, () => t('ui_etkinlik_adi_gerekli')],
    ['başlangıç yoksa', { title: 'Etkinlik', startsAt: '' }, () => t('ui_gecerli_bir_baslangic_zamani_sec')],
    ['bitiş başlangıçtan önceyse', { title: 'Etkinlik', startsAt: '2026-10-01T18:00', endsAt: '2026-10-01T17:00' }, () => t('ui_bitis_zamani_baslangictan_sonra_olmali')],
    ['bitiş başlangıca eşitse', { title: 'Etkinlik', startsAt: '2026-10-01T18:00', endsAt: '2026-10-01T18:00' }, () => t('ui_bitis_zamani_baslangictan_sonra_olmali')],
  ])('%s istek GÖNDERİLMEZ', async (_label, values, expected) => {
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click();
    await flush();
    apiFetch.mockClear();

    await fill(values);
    await submit();

    expect(errorText()).toBe(expected());
    expect(apiFetch.mock.calls.filter(call => (call[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);
  });

  it('tarih denetimi GEÇERSİZ metni kabul etmez; alan boş kalır', async () => {
    // `datetime-local` denetimi geçersiz bir değeri hiç saklamaz. Bu yüzden
    // "bitiş yazıldı ama çözülemedi" durumu arayüzden ÜRETİLEMEZ; alan boş
    // kalır ve etkinlik bitişsiz oluşturulur.
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click();
    await flush();
    apiFetch.mockClear();

    await fill({ title: 'Etkinlik', startsAt: '2026-10-01T18:00', endsAt: 'yarın' });
    const endInput = [...createBox()!.querySelectorAll<HTMLInputElement>('input')].at(-1)!;
    expect(endInput.value).toBe('');

    await submit();

    const post = apiFetch.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'POST')!;
    expect(JSON.parse(String((post[1] as RequestInit).body)).endsAt).toBeUndefined();
  });

  it('geçerli etkinlik ISO zaman damgalarıyla oluşturulur ve form SIFIRLANIR', async () => {
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click();
    await flush();
    apiFetch.mockClear();

    await fill({ title: '  Sürüm partisi  ', description: '  kutlama  ', location: '  Kadıköy  ', startsAt: '2026-10-01T18:00', endsAt: '2026-10-01T21:00' });
    await submit();

    const post = apiFetch.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'POST')!;
    expect(post[0]).toBe(`/api/servers/${SRV}/events`);
    const body = JSON.parse(String((post[1] as RequestInit).body)) as Record<string, string>;
    expect(body.title).toBe('Sürüm partisi');
    expect(body.description).toBe('kutlama');
    expect(body.location).toBe('Kadıköy');
    expect(new Date(body.startsAt!).toISOString()).toBe(body.startsAt);
    expect(new Date(body.endsAt!).getTime()).toBeGreaterThan(new Date(body.startsAt!).getTime());
    await waitFor(() => expect(createBox()).toBeNull());
  });

  it('yalnız boşluktan ibaret açıklama/konum GÖNDERİLMEZ', async () => {
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click();
    await flush();
    apiFetch.mockClear();

    await fill({ title: 'Etkinlik', description: '   ', location: '   ', startsAt: '2026-10-01T18:00' });
    await submit();

    const post = apiFetch.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'POST')!;
    const body = JSON.parse(String((post[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body.description).toBeUndefined();
    expect(body.location).toBeUndefined();
    expect(body.endsAt).toBeUndefined();
  });

  it.each([
    [403, () => t('ui_etkinligi_yonetme_yetkin_yok')],
    [429, () => t('ui_cok_hizli_islem_yapiliyor_biraz_sonra_tekrar_dene')],
    [500, () => t('ui_etkinlik_olusturulamadi')],
  ])('oluşturma %i durumunda form KORUNUR', async (status, expected) => {
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click();
    await flush();
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/me/permissions')) return response({ permissions: ADMINISTRATOR });
      if (init?.method === 'POST') return response({ error: 'x' }, status);
      return response({ events: [eventRow()], total: 1 });
    });

    await fill({ title: 'Korunacak', startsAt: '2026-10-01T18:00' });
    await submit();

    expect(errorText()).toBe(expected());
    expect(createBox()).not.toBeNull();
    expect(createBox()!.querySelector<HTMLInputElement>('input')!.value).toBe('Korunacak');
  });

  it('oluşturma taşıma hatası sabit metne düşer', async () => {
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click();
    await flush();
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/me/permissions')) return response({ permissions: ADMINISTRATOR });
      if (init?.method === 'POST') throw new Error('offline');
      return response({ events: [eventRow()], total: 1 });
    });

    await fill({ title: 'Etkinlik', startsAt: '2026-10-01T18:00' });
    await submit();

    expect(errorText()).toBe(t('ui_etkinlik_olusturulamadi'));
  });

  it('düzenlerken boşaltılan açıklama, konum ve bitiş BOŞ gönderilir', async () => {
    render(ServerEventsPanel);
    await openPanel();
    document.querySelector<HTMLButtonElement>('.event-manage .secondary')!.click();
    await flush();
    apiFetch.mockClear();

    await fill({ description: '', location: ' ', endsAt: '' });
    await submit();

    const patch = apiFetch.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PATCH')!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ description: '', location: '', endsAt: '' });
  });

  it('DÜZENLE mevcut değerleri yükler ve PATCH gönderir', async () => {
    render(ServerEventsPanel);
    await openPanel();

    document.querySelector<HTMLButtonElement>('.event-manage .secondary')!.click();
    await flush();

    const titleInput = createBox()!.querySelector<HTMLInputElement>('input')!;
    expect(titleInput.value).toBe('Sürüm partisi');

    apiFetch.mockClear();
    await fill({ title: 'Güncellenmiş ad' });
    await submit();

    const patch = apiFetch.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'PATCH')!;
    expect(patch[0]).toBe(`/api/servers/${SRV}/events/ev-1`);
    expect(JSON.parse(String((patch[1] as RequestInit).body)).title).toBe('Güncellenmiş ad');
    await waitFor(() => expect(createBox()).toBeNull());
  });

  it('düzenlemede de zaman doğrulaması uygulanır', async () => {
    render(ServerEventsPanel);
    await openPanel();
    document.querySelector<HTMLButtonElement>('.event-manage .secondary')!.click();
    await flush();
    apiFetch.mockClear();

    await fill({ title: '  ' });
    await submit();
    expect(errorText()).toBe(t('ui_etkinlik_adi_gerekli'));

    await fill({ title: 'Ad', startsAt: '', endsAt: '' });
    await submit();
    expect(errorText()).toBe(t('ui_gecerli_bir_baslangic_zamani_sec'));

    await fill({ startsAt: '2026-10-01T18:00', endsAt: '2026-10-01T17:00' });
    await submit();
    expect(errorText()).toBe(t('ui_bitis_zamani_baslangictan_sonra_olmali'));

    expect(apiFetch.mock.calls.filter(call => (call[1] as RequestInit | undefined)?.method === 'PATCH')).toHaveLength(0);
  });

  it('düzenleme reddedilirse hata gösterilir ve liste tazelenir', async () => {
    render(ServerEventsPanel);
    await openPanel();
    document.querySelector<HTMLButtonElement>('.event-manage .secondary')!.click();
    await flush();
    apiFetch.mockClear();
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return response({ error: 'x' }, 403);
      return response({ events: [eventRow()], total: 1 });
    });

    await submit();

    expect(errorText()).toBe(t('ui_etkinligi_yonetme_yetkin_yok'));
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — katılım yanıtı', () => {
  const rsvpButtons = () => [...cards()[0]!.querySelectorAll<HTMLButtonElement>('.rsvp-actions button')];

  it('yanıt POST ile kaydedilir ve liste tazelenir', async () => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockClear();

    rsvpButtons()[0]!.click();
    await flush();

    const post = apiFetch.mock.calls[0]!;
    expect(post[0]).toBe(`/api/servers/${SRV}/events/ev-1/rsvp`);
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ status: 'going' });
    expect(apiFetch.mock.calls.length).toBeGreaterThan(1);
  });

  it('mevcut yanıt KALDIRILABİLİR', async () => {
    apiFetch = makeApi([eventRow({ my_rsvp: 'going' })]);
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockClear();

    const remove = rsvpButtons().at(-1)!;
    remove.click();
    await flush();

    expect(apiFetch.mock.calls[0]![0]).toBe(`/api/servers/${SRV}/events/ev-1/rsvp`);
    expect((apiFetch.mock.calls[0]![1] as RequestInit).method).toBe('DELETE');
  });

  it('yanıt verilmemişse KALDIR düğmesi yoktur', async () => {
    render(ServerEventsPanel);
    await openPanel();

    expect(rsvpButtons()).toHaveLength(3);
  });

  it.each([
    [403, () => t('ui_bu_etkinlige_erisimin_yok')],
    [404, () => t('ui_etkinlik_artik_bulunamiyor')],
    [500, () => t('ui_katilim_yaniti_kaydedilemedi')],
  ])('yanıt %i durumunda hata gösterir ve liste tazelenir', async (status, expected) => {
    render(ServerEventsPanel);
    await openPanel();
    let rsvpCall = 0;
    apiFetch.mockImplementation(async (url: string) => {
      if (url.includes('/rsvp')) { rsvpCall += 1; return response({ error: 'x' }, status); }
      if (url.includes('/me/permissions')) return response({ permissions: 0 });
      return response({ events: [eventRow()], total: 1 });
    });

    rsvpButtons()[1]!.click();
    await flush();

    expect(rsvpCall).toBe(1);
    expect(errorText()).toBe(expected());
  });

  it('yanıt taşıma hatası sabit metne düşer', async () => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockImplementation(async (url: string) => {
      if (url.includes('/rsvp')) throw new Error('offline');
      return response({ events: [eventRow()], total: 1 });
    });

    rsvpButtons()[2]!.click();
    await flush();

    expect(errorText()).toBe(t('ui_katilim_yaniti_kaydedilemedi'));
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — silme', () => {
  beforeEach(() => { permissions = ADMINISTRATOR; });

  const deleteButton = () => document.querySelector<HTMLButtonElement>('.event-manage .danger')!;

  it('ONAYLANMAZSA istek GİTMEZ', async () => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockClear();

    deleteButton().click();
    await chooseProductDialog('cancel');

    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('onaylanırsa DELETE gider ve liste tazelenir', async () => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockClear();

    deleteButton().click();
    await chooseProductDialog('confirm');

    expect(apiFetch.mock.calls[0]![0]).toBe(`/api/servers/${SRV}/events/ev-1`);
    expect((apiFetch.mock.calls[0]![1] as RequestInit).method).toBe('DELETE');
    expect(apiFetch.mock.calls.length).toBeGreaterThan(1);
  });

  it('silme reddedilirse hata gösterilir', async () => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return response({ error: 'x' }, 403);
      if (url.includes('/me/permissions')) return response({ permissions: ADMINISTRATOR });
      return response({ events: [eventRow()], total: 1 });
    });

    deleteButton().click();
    await chooseProductDialog('confirm');

    expect(errorText()).toBe(t('ui_etkinligi_yonetme_yetkin_yok'));
  });

  it('DÜZENLENEN etkinlik silinirse düzenleyici KAPANIR', async () => {
    render(ServerEventsPanel);
    await openPanel();

    document.querySelector<HTMLButtonElement>('.event-manage .secondary')!.click();
    await flush();
    expect(createBox()).not.toBeNull();

    deleteButton().click();
    await chooseProductDialog('confirm');

    expect(createBox()).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('ServerEventsPanel — gerçek zamanlı ve temizlik', () => {
  it.each([
    'server:event:created', 'server:event:updated', 'server:event:deleted', 'server:event:rsvp', 'server:event:invitation',
  ])('%s olayı listeyi tazeler', async (event) => {
    render(ServerEventsPanel);
    await openPanel();
    apiFetch.mockClear();

    emit(event);
    await flush();

    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('panel KAPALIYKEN olaylar istek üretmez', async () => {
    render(ServerEventsPanel);
    await openPanel();
    BridgeRegistry.call('closeServerEvents');
    await flush();
    apiFetch.mockClear();

    emit('server:event:updated');
    await flush();

    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('soket sonradan hazır olduğunda yeniden bağlanılır', async () => {
    BridgeRegistry.unregister('socket');
    render(ServerEventsPanel);
    await openPanel();

    installSocket();
    document.dispatchEvent(new Event('bridge:socket-ready'));
    await flush();
    apiFetch.mockClear();

    emit('server:event:created');
    await flush();

    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('yeniden bağlanma olayında ESKİ dinleyiciler sökülür', async () => {
    render(ServerEventsPanel);
    await openPanel();
    const firstOff = socketOff;

    installSocket();
    document.dispatchEvent(new Event('bridge:socket-reconnected'));
    await flush();

    expect(firstOff).toHaveBeenCalledTimes(5);
  });

  it('Escape ve arka plan tıklaması kapatır, panelin içi kapatmaz', async () => {
    render(ServerEventsPanel);
    await openPanel();

    await fireEvent.click(panel()!);
    await flush();
    expect(panel()).not.toBeNull();

    await fireEvent.keyDown(panel()!, { key: 'Escape' });
    await flush();
    expect(panel()).toBeNull();

    await openPanel();
    await fireEvent.click(document.querySelector('.events-overlay')!);
    await flush();
    expect(panel()).toBeNull();
  });

  it('kapanışta odak açan öğeye GERİ VERİLİR', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    render(ServerEventsPanel);
    await openPanel();
    BridgeRegistry.call('closeServerEvents');
    await flush();
    await new Promise(resolve => queueMicrotask(() => resolve(null)));

    expect(document.activeElement).toBe(opener);
  });

  it('unmount kayıtları ve dinleyicileri söker', async () => {
    const view = render(ServerEventsPanel);
    await openPanel();

    view.unmount();
    await flush();

    expect(BridgeRegistry.has('openServerEvents')).toBe(false);
    expect(BridgeRegistry.has('closeServerEvents')).toBe(false);
    expect(socketOff).toHaveBeenCalledTimes(5);
  });

  it('soket sahibi YOKKEN de panel çalışır', async () => {
    BridgeRegistry.unregister('socket');
    const view = render(ServerEventsPanel);
    await openPanel();

    expect(panel()).not.toBeNull();
    expect(() => view.unmount()).not.toThrow();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// X-P10-C — "Add to calendar" downloads the authenticated .ics export
describe('ServerEventsPanel — add to calendar', () => {
  function withIcs(ics: () => Response | Promise<Response>) {
    const base = makeApi();
    apiFetch = vi.fn(async (url: string, init?: RequestInit) => (url.endsWith('/ics') ? ics() : base(url, init as never)));
    BridgeRegistry.register('apiFetch', apiFetch as never);
  }
  const calendarButton = () => document.querySelector<HTMLButtonElement>('[data-testid="event-add-to-calendar"]');

  it('fetches the event calendar through the authenticated API and hands it over as a local file', async () => {
    withIcs(() => new Response('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', { status: 200, headers: { 'Content-Type': 'text/calendar' } }));
    const created: Blob[] = [];
    const createSpy = vi.fn((b: Blob) => { created.push(b); return 'blob:ics-1'; });
    const revokeSpy = vi.fn();
    Object.assign(URL, { createObjectURL: createSpy, revokeObjectURL: revokeSpy });
    const clicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicks.push(`${this.href}|${this.download}`); });
    render(ServerEventsPanel);
    await openPanel();
    calendarButton()!.click();
    await waitFor(() => expect(clicks).toEqual(['blob:ics-1|event.ics']));
    expect(apiFetch).toHaveBeenCalledWith(`/api/servers/${SRV}/events/ev-1/ics`, { method: 'GET', cache: 'no-store' });
    expect(created[0].type).toBe('text/calendar');
    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('blob:ics-1'));
    expect(errorText()).toBe('');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('a refused or failed download says so', async () => {
    withIcs(() => new Response('{}', { status: 404 }));
    render(ServerEventsPanel);
    await openPanel();
    calendarButton()!.click();
    await waitFor(() => expect(errorText()).toBe(t('event_calendar_failed', 'Takvim dosyası indirilemedi.')));
    cleanup();
    withIcs(() => { throw new TypeError('offline'); });
    render(ServerEventsPanel);
    await openPanel();
    calendarButton()!.click();
    await waitFor(() => expect(errorText()).toBe(t('event_calendar_failed', 'Takvim dosyası indirilemedi.')));
  });

  it('the button names the event for screen readers', async () => {
    render(ServerEventsPanel);
    await openPanel();
    expect(calendarButton()!.getAttribute('aria-label')).toContain('Sürüm partisi');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// X-P10-C — recurring events in the panel (server migration 099)
describe('ServerEventsPanel — recurrence', () => {
  beforeEach(() => { permissions = ADMINISTRATOR; });
  const input = async (sel: string, value: string) => {
    const el = document.querySelector<HTMLInputElement | HTMLSelectElement>(sel)!;
    if (el instanceof HTMLSelectElement) await fireEvent.change(el, { target: { value } });
    else await fireEvent.input(el, { target: { value } });
    await flush();
  };
  const bodyOf = (method: string) => {
    const call = apiFetch.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === method)!;
    return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
  };

  it('a one-off event sends recurrence: null; a weekly series sends its rule with the count clamped to 2..52', async () => {
    render(ServerEventsPanel);
    await openPanel();
    createToggle()!.click(); await flush();
    const box = createBox()!;
    const [titleInput, , , startInput] = [...box.querySelectorAll<HTMLInputElement>('input, textarea')];
    await fireEvent.input(titleInput!, { target: { value: 'Tek sefer' } });
    await fireEvent.input(startInput!, { target: { value: '2026-12-01T18:00' } });
    expect(document.querySelector('[data-testid="event-repeat-count"]')).toBeNull();
    apiFetch.mockClear();
    document.querySelector<HTMLButtonElement>('.create-actions .primary')!.click(); await flush();
    expect(bodyOf('POST').recurrence).toBeNull();

    createToggle()!.click(); await flush();
    const box2 = createBox()!;
    const [t2, , , s2] = [...box2.querySelectorAll<HTMLInputElement>('input, textarea')];
    await fireEvent.input(t2!, { target: { value: 'Haftalık' } });
    await fireEvent.input(s2!, { target: { value: '2026-12-01T18:00' } });
    await input('[data-testid="event-repeat-freq"]', 'weekly');
    await input('[data-testid="event-repeat-count"]', '99');
    apiFetch.mockClear();
    document.querySelector<HTMLButtonElement>('.create-actions .primary')!.click(); await flush();
    expect(bodyOf('POST').recurrence).toEqual({ freq: 'weekly', count: 52 });
  });

  it('a stored series is summarised on its card, prefilled when edited, and cleared with "does not repeat"', async () => {
    apiFetch = makeApi([eventRow({ recurrence_freq: 'monthly', recurrence_count: 6 })]);
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();
    expect(document.querySelector('[data-testid="event-recurrence"]')!.textContent).toBe(t('event_repeat_summary_monthly', 'Her ay · {count} kez', { count: 6 }));
    [...document.querySelectorAll<HTMLButtonElement>('.event-manage button')][0]!.click(); await flush();
    expect(document.querySelector<HTMLSelectElement>('[data-testid="event-repeat-freq"]')!.value).toBe('monthly');
    expect(document.querySelector<HTMLInputElement>('[data-testid="event-repeat-count"]')!.value).toBe('6');
    await input('[data-testid="event-repeat-freq"]', '');
    apiFetch.mockClear();
    document.querySelector<HTMLButtonElement>('.create-actions .primary')!.click(); await flush();
    expect(bodyOf('PATCH').recurrence).toBeNull();
  });

  it('an invalid stored rule is shown as a one-off', async () => {
    apiFetch = makeApi([eventRow({ recurrence_freq: 'yearly', recurrence_count: 6 }), eventRow({ id: 'ev-2', recurrence_freq: 'daily', recurrence_count: 1 })], 2);
    BridgeRegistry.register('apiFetch', apiFetch as never);
    render(ServerEventsPanel);
    await openPanel();
    expect(document.querySelector('[data-testid="event-recurrence"]')).toBeNull();
  });
});

describe('X-P10-C: cancelling and restoring a single occurrence (server migration 101)', () => {
  const START = '2026-12-01T18:00:00.000Z';
  const NEXT = '2026-12-15T18:00:00.000Z';
  const weekly = (over: Record<string, unknown> = {}) => eventRow({
    starts_at: START, ends_at: null, recurrence_freq: 'weekly', recurrence_count: 4, next_occurrence_at: NEXT, ...over,
  });
  const occurrenceCalls = () => apiFetch.mock.calls.filter(([url]) => String(url).endsWith('/occurrences'));
  const bodyOfOccurrence = (i = 0) => JSON.parse(String((occurrenceCalls()[i]![1] as RequestInit).body));
  function install(list: unknown[], occurrenceStatus = 200): void {
    permissions = MANAGE_SERVER;
    apiFetch = vi.fn(async (url: string) => {
      if (url.includes('/me/permissions')) return response({ permissions });
      if (String(url).endsWith('/occurrences')) return response({}, occurrenceStatus);
      return response({ events: list, total: list.length });
    });
    BridgeRegistry.register('apiFetch', apiFetch as never);
  }
  const cancelButton = () => document.querySelector<HTMLButtonElement>('[data-testid="event-cancel-occurrence"]');

  it('a manager cancels the shown next date after confirming; the list reloads', async () => {
    install([weekly()]);
    render(ServerEventsPanel);
    await openPanel();
    cancelButton()!.click();
    await chooseProductDialog('cancel');
    expect(occurrenceCalls()).toHaveLength(0);
    cancelButton()!.click();
    await chooseProductDialog('confirm');
    await waitFor(() => expect(occurrenceCalls()).toHaveLength(1));
    expect(occurrenceCalls()[0]![0]).toBe(`/api/servers/${SRV}/events/ev-1/occurrences`);
    expect((occurrenceCalls()[0]![1] as RequestInit).method).toBe('PUT');
    expect(bodyOfOccurrence()).toEqual({ at: NEXT, cancelled: true });
    expect(errorText()).toBe('');
  });

  it('lists cancelled dates (same date arithmetic as the server, month-end clamp) and restores one without a dialog', async () => {
    install([weekly({ recurrence_skips: [2, 1, 1, 9, -1] }), weekly({
      id: 'ev-2', starts_at: '2027-01-31T10:00:00.000Z', recurrence_freq: 'monthly', recurrence_count: 3, recurrence_skips: [1], next_occurrence_at: '2027-01-31T10:00:00.000Z',
    }), weekly({ id: 'ev-3', recurrence_freq: 'daily', recurrence_count: 3, recurrence_skips: [2] })]);
    render(ServerEventsPanel);
    await openPanel();
    const lists = [...document.querySelectorAll('[data-testid="event-cancelled-dates"]')];
    expect(lists.map((l) => [...l.querySelectorAll('time')].map((tm) => tm.dateTime))).toEqual([
      ['2026-12-08T18:00:00.000Z', NEXT],
      ['2027-02-28T10:00:00.000Z'],
      ['2026-12-03T18:00:00.000Z'],
    ]);
    lists[0]!.querySelectorAll<HTMLButtonElement>('[data-testid="event-restore-occurrence"]')[1]!.click();
    await waitFor(() => expect(occurrenceCalls()).toHaveLength(1));
    expect(bodyOfOccurrence()).toEqual({ at: NEXT, cancelled: false });
    expect(document.querySelector('[data-product-dialog-action="confirm"]')).toBeNull();
  });

  it('a refused change shows the conflict or the generic message and reloads', async () => {
    install([weekly({ recurrence_skips: [1] })], 409);
    render(ServerEventsPanel);
    await openPanel();
    document.querySelector<HTMLButtonElement>('[data-testid="event-restore-occurrence"]')!.click();
    await waitFor(() => expect(errorText()).toBe(t('event_occurrence_conflict')));
    const restore = () => document.querySelector<HTMLButtonElement>('[data-testid="event-restore-occurrence"]')!;
    await waitFor(() => expect(restore().disabled).toBe(false)); // busy until the reload finished
    install([weekly({ recurrence_skips: [1] })], 500);
    document.querySelector<HTMLButtonElement>('[data-testid="event-restore-occurrence"]')!.click();
    await waitFor(() => expect(errorText()).toBe(t('event_occurrence_failed')));
    await waitFor(() => expect(restore().disabled).toBe(false));
    apiFetch.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/occurrences')) throw new TypeError('offline');
      if (url.includes('/me/permissions')) return response({ permissions });
      return response({ events: [weekly({ recurrence_skips: [1] })], total: 1 });
    });
    document.querySelector<HTMLButtonElement>('[data-testid="event-restore-occurrence"]')!.click();
    await waitFor(() => expect(errorText()).toBe(t('event_occurrence_failed')));
  });

  it('no controls for non-managers, one-off events, finished series or non-scheduled events', async () => {
    install([weekly({ recurrence_skips: [1] })]);
    permissions = 0;
    render(ServerEventsPanel);
    await openPanel();
    expect(cancelButton()).toBeNull();
    expect(document.querySelector('[data-testid="event-cancelled-dates"]')).not.toBeNull(); // members still see the dates
    expect(document.querySelector('[data-testid="event-restore-occurrence"]')).toBeNull();
    cleanup();

    install([eventRow({ id: 'one-off' }), weekly({ id: 'over', next_occurrence_at: null }), weekly({ id: 'paused', status: 'cancelled', recurrence_skips: [1] })]);
    render(ServerEventsPanel);
    await openPanel();
    expect(cancelButton()).toBeNull();
    expect(document.querySelector('[data-testid="event-restore-occurrence"]')).toBeNull();
  });
});
