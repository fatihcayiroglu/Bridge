// client/tests/activity-host-svelte.test.ts
// ════════════════════════════════════════════════════════════════════════════
// ACTIVITY KONAK PANELİ — yaşam döngüsü regresyon matrisi (Round 8)
// ════════════════════════════════════════════════════════════════════════════
// Gerçek Svelte sahibi mount edilir; yalnız tarayıcı/registry sınırları
// sahtelenir (ChannelStagePanel.test.ts deseni). Kapsam:
//   · launcher görünürlüğü (ses kanalı + RTC bağlı)
//   · activity:start emit sözleşmesi (activityId/channelId/serverId)
//   · activity:started yayını → iframe mount (src + sandbox sözleşmesi)
//   · sayfa chess:ready mesajı → köprü entegrasyonu (chess:join emit)
//   · activity:ended / ayrılma / kanal değişimi → iframe yıkımı
//   · katılımcı listesinden düşme → yerel yıkım
//   · voice:room-update → chess:participants isim kaynağı

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/svelte';
import ActivityHostPanel from '../js/core/ActivityHostPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.js';
import { setLocale } from '../js/core/i18n/index.ts';

interface Channel { _id: string; name: string; type?: string }

let currentChannel: Channel | null = null;
let inVoice = false;

const rtc = {
  isInVoice: vi.fn(() => inVoice),
  currentChannelId: null as string | null,
};

/** Sahte socket: on() çağrılarını olay → işleyici tablosunda yakalar. */
const socketHandlers = new Map<string, (...args: unknown[]) => void>();
const socketEmit = vi.fn();
const socket = {
  emit: socketEmit,
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    socketHandlers.set(event, handler);
  }),
  off: vi.fn((event: string) => { socketHandlers.delete(event); }),
};

function select(channel: Channel | null): Promise<void> {
  currentChannel = channel;
  return act(() => {
    document.dispatchEvent(new CustomEvent('bridge:channel-selected', {
      detail: { channelId: channel?._id ?? null },
    }));
  });
}

/** Sunucudan yayın gelmiş gibi panelin socket işleyicisini tetikler. */
function serverPush(event: string, payload: unknown): Promise<void> {
  const handler = socketHandlers.get(event);
  if (!handler) throw new Error(`Panel ${event} aboneliği kurmadı`);
  return act(() => { handler(payload); });
}

function voice(id = 'voice-1', name = 'Lounge'): Channel {
  return { _id: id, name, type: 'voice' };
}

const STARTED_CHESS = {
  activityId: 'chess',
  channelId: 'voice-1',
  serverId: 'server-1',
  hostUserId: 'user-1',
  participants: ['user-1'],
  startedAt: 12345,
  sessionId: 'sess-111',
};

beforeEach(async () => {
  currentChannel = null;
  inVoice = false;
  socketHandlers.clear();
  vi.clearAllMocks();

  // Panel artık i18n yoluyla çeviriyor. jsdom'da algılanan locale 'en' olurdu
  // ve tablo YÜKLENMEDEN önce t() Türkçe yedeği döndürürdü (zamana bağlı
  // metin = kırılgan iddia). Dili açıkça 'tr' yapıp tabloyu bekleyerek
  // metin iddialarını deterministik hâle getiririz.
  await setLocale('tr');

  BridgeRegistry.register('getCurrentChannel', () => currentChannel);
  BridgeRegistry.register('getCurrentServer', () => ({ _id: 'server-1' }));
  BridgeRegistry.register('getMe', () => ({ _id: 'user-1', displayName: 'Ali', avatarColor: '#f00' }));
  BridgeRegistry.register('rtc', rtc as never);
  BridgeRegistry.register('socket', socket as never);
});

afterEach(() => {
  cleanup();
  socketHandlers.clear();
});

describe('ActivityHostPanel — launcher görünürlüğü', () => {
  it('ses kanalında ve RTC bağlıyken başlat düğmeleri görünür', async () => {
    currentChannel = voice();
    inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    expect(container.querySelector('[data-activity-host="launcher"]')).toBeTruthy();
    expect(container.textContent).toContain('Satranç Başlat');
    expect(container.textContent).toContain('Birlikte Çiz');
  });

  it('metin kanalında launcher görünmez (activity bir ses odası özelliğidir)', async () => {
    currentChannel = { _id: 'text-1', name: 'general', type: 'text' };
    inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    expect(container.querySelector('[data-activity-host="launcher"]')).toBeFalsy();
  });

  it("RTC bağlı değilken (sunucu authz'ı da zaten reddeder) launcher gizli", async () => {
    currentChannel = voice();
    inVoice = false;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    expect(container.querySelector('[data-activity-host="launcher"]')).toBeFalsy();
  });
});

describe('ActivityHostPanel — başlatma sözleşmesi', () => {
  it('Satranç düğmesi activity:start {activityId, channelId, serverId} yayar', async () => {
    currentChannel = voice();
    inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const btn = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.includes('Satranç Başlat'))!;
    await act(() => { btn.click(); });
    expect(socketEmit).toHaveBeenCalledWith('activity:start', {
      activityId: 'chess', channelId: 'voice-1', serverId: 'server-1',
    });
  });
});

describe('ActivityHostPanel — oturum aktivasyonu ve iframe sözleşmesi', () => {
  it('activity:started yayını iframe mount eder (src + sandbox + nonce rotası)', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});

    await serverPush('activity:started', STARTED_CHESS);
    const frame = container.querySelector('iframe');
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('src')).toBe(
      '/activities/chess/index.html?channel=voice-1&session=sess-111');
    // Round 9: allow-same-origin KALDIRILDI. Same-origin içerikte bu bayrak
    // sandbox izolasyonunu kendi kendine yenilgiye uğratır (gömülü sayfa
    // parent DOM/localStorage/BridgeRegistry'ye erişir, kendi sandbox'ını
    // sökebilir — HTML spesifikasyonunun tam uyardığı kombinasyon). Sayfa
    // artık OPAK origin'de çalışır; protokol referrer-origin hedefli
    // postMessage ile uyumlu hâle getirildi (activity-bridge + sayfalar).
    // allow-scripts yalnızdır; allow-same-origin ASLA dönmemeli.
    const sandboxAttr = frame?.getAttribute('sandbox') ?? '';
    expect(sandboxAttr).toBe('allow-scripts');
    expect(sandboxAttr).not.toContain('allow-same-origin');
    expect(container.querySelector('[data-activity-host="chess"]')).toBeTruthy();
    // Launcher artık görünmez (çift yüzey yok)
    expect(container.querySelector('[data-activity-host="launcher"]')).toBeFalsy();
  });

  it('BAŞLATAN OLMAYAN da aynı yayını alır ve iframe mount eder', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, hostUserId: 'user-9', participants: ['user-9'] });
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.textContent).not.toContain('hostsun');   // host rozeti yok
  });

  it('mount edilmeyen activity türü (watch-together) iframe AÇMAZ', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, activityId: 'watch-together' });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('başka kanala ait activity:started bu panelde mount etmez', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, channelId: 'voice-2' });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('sayfadan chess:ready → köprü chess:join + activity:join yayar (panel↔köprü entegrasyonu)', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);

    const frame = await waitFor(() => {
      const f = container.querySelector('iframe');
      if (!f) throw new Error('iframe mount olmadı');
      return f;
    });
    // Iframe jsdom'da yüklenmez (about:blank kalır); contentWindow yine de
    // köprünün source doğrulaması için GERÇEK pencere nesnesidir.
    const frameWindow = frame.contentWindow;
    expect(frameWindow).toBeTruthy();

    socketEmit.mockClear();
    await act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'chess:ready', channelId: 'voice-1', sessionId: 'sess-111' },
        origin: location.origin,
        source: frameWindow,
      }));
    });
    expect(socketEmit).toHaveBeenCalledWith('activity:join', { channelId: 'voice-1', sessionId: 'sess-111' });
    expect(socketEmit).toHaveBeenCalledWith('chess:join', { channelId: 'voice-1' });

    // Yanlış kaynaklı mesaj (başka pencere) yok sayılır
    socketEmit.mockClear();
    await act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'chess:ready', channelId: 'voice-1', sessionId: 'sess-111' },
        origin: location.origin,
        source: window,
      }));
    });
    expect(socketEmit).not.toHaveBeenCalled();
  });

  it('voice:room-update isimleri chess:participants sentezine taşır', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    await serverPush('voice:room-update', {
      channelId: 'voice-1',
      peers: [
        { socketId: 's1', userId: 'user-1', displayName: 'Ali', avatarColor: '#f00' },
        { socketId: 's2', userId: 'user-2', displayName: 'Veli', avatarColor: '#0f0' },
      ],
    });

    const frame = container.querySelector('iframe')!;
    const posted: Array<[unknown, string]> = [];
    const raw = frame.contentWindow!.postMessage;
    // jsdom contentWindow.postMessage gerçek uygulamadır; yakalamak için sar.
    frame.contentWindow!.postMessage = (msg: unknown, origin: string) => {
      posted.push([msg, origin]);
    };
    try {
      await serverPush('chess:started', { state: { whiteUserId: 'user-1', blackUserId: 'user-2' } });
    } finally {
      frame.contentWindow!.postMessage = raw;
    }
    expect(posted.length).toBe(1);
    // Round 9: alıcı opak originli sandbox çerçevesidir; postMessage hedefi
    // '*' olmak zorundadır (opak origin ancak jokerle eşleşir). Dağıtım
    // yapısal olarak o pencereyle sınırlıdır — postMessage onun nesnesi
    // üzerinde çağrılır (bkz. activity-bridge.ts postToPage notu).
    expect(posted[0][1]).toBe('*');
    expect(posted[0][0]).toMatchObject({
      type: 'chess:participants',
      participants: [
        { userId: 'user-2', name: 'Veli' },
        { userId: 'user-1', name: 'Ali' },
      ],
    });
  });
});

describe('ActivityHostPanel — yıkım yolları', () => {
  it('activity:ended (host ayrıldı) iframe kaldırır', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    expect(container.querySelector('iframe')).toBeTruthy();
    await serverPush('activity:ended', { channelId: 'voice-1' });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('a late activity:ended of the previous session keeps the running activity open', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    await serverPush('activity:ended', { channelId: 'voice-1', sessionId: 'previous-session' });
    expect(container.querySelector('iframe')).toBeTruthy();
    await serverPush('activity:ended', { channelId: 'voice-1', sessionId: STARTED_CHESS.sessionId });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('Ayrıl düğmesi activity:leave yayar ve iframe kaldırır', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    const btn = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent === 'Ayrıl')!;
    await act(() => { btn.click(); });
    expect(socketEmit).toHaveBeenCalledWith('activity:leave', { channelId: 'voice-1' });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('katılımcı listesinden düşmek yerel yıkımı tetikler', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    await serverPush('activity:participants_updated', {
      channelId: 'voice-1',
      participants: ['user-2', 'user-3'],   // user-1 artık listede değil
    });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('keeps a joining guest mounted until the roster confirms membership and later removes it', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, activityId: 'draw-together',
      hostUserId: 'user-9', participants: ['user-9'] });
    const frame = container.querySelector('iframe');
    expect(frame).toBeTruthy();

    await serverPush('activity:participants_updated', { channelId: 'voice-1', participants: ['user-9'] });
    expect(container.querySelector('iframe')).toBe(frame);

    await serverPush('activity:join_ok', { channelId: 'voice-1', sessionId: 'sess-111', participants: ['user-9', 'user-1'] });
    expect(container.querySelector('iframe')).toBe(frame);
    await serverPush('activity:participants_updated', { channelId: 'voice-1', participants: ['user-9'] });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  // Chess varyantı: aynı ortak işleyici (activity:participants_updated) satranç
  // misafirinde de aynı sıralamayı yaşadı — gerçek tarayıcı izinde misafir
  // `activity:join_ok` ÖNCESİ yalnız host'lu listeyi aldı ve iframe'i kaldırdı
  // (chess-browser-owner-final.log; draw-together izi:
  // draw-together-participant-order-red.log). Bu varyant sözleşmeyi satranç
  // aktivitesi için ayrıca sabitler: yıkım yalnız ONAYLANMIŞ üyelik listeden
  // düşünce tetiklenir.
  it('keeps a joining chess guest mounted until the roster confirms membership and later removes it', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS,
      hostUserId: 'user-9', participants: ['user-9'] });
    const frame = container.querySelector('iframe');
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('src')).toContain('/activities/chess/');

    await serverPush('activity:participants_updated', { channelId: 'voice-1', participants: ['user-9'] });
    expect(container.querySelector('iframe')).toBe(frame);

    await serverPush('activity:join_ok', { channelId: 'voice-1', sessionId: 'sess-111', participants: ['user-9', 'user-1'] });
    expect(container.querySelector('iframe')).toBe(frame);
    await serverPush('activity:participants_updated', { channelId: 'voice-1', participants: ['user-9'] });
    expect(container.querySelector('iframe')).toBeFalsy();
  });

  it('farklı kanala geçmek iframe kaldırır ve activity:list ile resync başlatır', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    expect(container.querySelector('iframe')).toBeTruthy();

    await select(voice('voice-2', 'Other'));
    expect(container.querySelector('iframe')).toBeFalsy();
    expect(socketEmit).toHaveBeenCalledWith('activity:list', { channelId: 'voice-2' });
  });

  it('activity:list_result mevcut oturumu geri yükler (resync yolu)', async () => {
    currentChannel = voice();
    inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    // Panel mount'ta activity:list yolladı; sunucu yanıtı aktif oturum döndürür
    await serverPush('activity:list_result', { ...STARTED_CHESS, participants: ['user-1', 'user-2'] });
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.textContent).toContain('2 katılımcı');
  });

  it('discovers an ongoing drawing after voice authorization when the selection lookup was too early', async () => {
    const { container } = render(ActivityHostPanel);
    await select(voice());
    expect(socketEmit).toHaveBeenCalledWith('activity:list', { channelId: 'voice-1' });
    await serverPush('activity:list_result', null);
    expect(container.querySelector('iframe')).toBeFalsy();
    socketEmit.mockClear();

    inVoice = true;
    const notifyJoined = (channelId: string) => act(() => {
      document.dispatchEvent(new CustomEvent('bridge:voice-joined', { detail: { channelId } }));
    });
    await notifyJoined('other-channel');
    expect(socketEmit).not.toHaveBeenCalled();
    await notifyJoined('voice-1');
    expect(socketEmit).toHaveBeenCalledOnce();
    expect(socketEmit).toHaveBeenCalledWith('activity:list', { channelId: 'voice-1' });

    await serverPush('activity:list_result', { ...STARTED_CHESS, activityId: 'draw-together', hostUserId: 'user-2', participants: ['user-2'] });
    expect(container.querySelector('[data-activity-host="draw-together"] iframe')).toBeTruthy();
    await notifyJoined('voice-1');
    expect(socketEmit).toHaveBeenCalledOnce();
  });
});

describe('ActivityHostPanel — abonelik temizliği', () => {
  it('unmount socket dinleyicilerini çözer (off çağrılır)', async () => {
    currentChannel = voice();
    render(ActivityHostPanel);
    await act(() => {});
    expect(socket.on).toHaveBeenCalled();
    const mounted = [...socketHandlers.keys()];
    expect(mounted.length).toBeGreaterThan(0);
    cleanup();
    // Svelte onDestroy → unbindSocketEvents → off
    const offCalls = socket.off.mock.calls.map(c => c[0]);
    for (const event of mounted) expect(offCalls).toContain(event);
    // window message dinleyicisi de kalkmalı: yeni bir activity yayını
    // unmount sonrası hata üretmemeli (işleyici yok).
    expect(() => window.dispatchEvent(new MessageEvent('message', { data: null }))).not.toThrow();
  });
});

// ════════════════════════════════════════════════════════════════════════════
// KENAR YOLLARI — registry eksikleri, geçersiz yayın yükleri, yeniden bağlanma
// ════════════════════════════════════════════════════════════════════════════
describe('ActivityHostPanel — kenar yolları ve savunma dalları', () => {
  it('kanal seçili değilken launcher görünmez (isVoiceChannel null yolu)', async () => {
    currentChannel = null;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    expect(container.querySelector('[data-activity-host="launcher"]')).toBeFalsy();
  });

  it('getCurrentChannel kayıtsızken panel sessizce boşta kalır ve resync emit yapmaz', async () => {
    BridgeRegistry.unregister('getCurrentChannel');
    render(ActivityHostPanel);
    await act(() => {});
    expect(socketEmit).not.toHaveBeenCalledWith('activity:list', expect.anything());
  });

  it('serverId kanal üzerinden çözülür: getCurrentServer null + channel.serverId', async () => {
    currentChannel = { _id: 'voice-1', name: 'Lounge', type: 'voice', serverId: 'srv-via-channel' };
    inVoice = true;
    BridgeRegistry.register('getCurrentServer', () => null);
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const btn = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.includes('Satranç'))!;
    await act(() => { btn.click(); });
    expect(socketEmit).toHaveBeenCalledWith('activity:start', {
      activityId: 'chess', channelId: 'voice-1', serverId: 'srv-via-channel',
    });
  });

  it('serverId hiçbir yerden çözülemezse başlatma emit yapılmaz', async () => {
    currentChannel = { _id: 'voice-1', name: 'Lounge', type: 'voice' };   // serverId yok
    inVoice = true;
    BridgeRegistry.register('getCurrentServer', () => null);
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const btn = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.includes('Satranç'))!;
    await act(() => { btn.click(); });
    expect(socketEmit).not.toHaveBeenCalledWith('activity:start', expect.anything());
  });

  it("getMe yalnız id alanı taşıyorsa hostsun rozeti buna göre hesaplanır", async () => {
    BridgeRegistry.register('getMe', () => ({ id: 'user-9' }));
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, hostUserId: 'user-9' });
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.textContent).toContain('hostsun');
  });

  it('hostUserId dizge değilse hostsun rozeti çıkmaz', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, hostUserId: 123 });
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.textContent).not.toContain('hostsun');
  });

  it('getMe yoksa hostsun rozeti çıkmaz ve kimlik anonim fallback kullanır', async () => {
    BridgeRegistry.unregister('getMe');
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', { ...STARTED_CHESS, activityId: 'draw-together' });
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.textContent).not.toContain('hostsun');

    // Sayfa aleni ready → init kimliği fallback değerlerle gider
    const frame = container.querySelector('iframe')!;
    const posted: Array<[unknown, string]> = [];
    const raw = frame.contentWindow!.postMessage;
    frame.contentWindow!.postMessage = (msg: unknown, origin: string) => { posted.push([msg, origin]); };
    try {
      await act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          data: { type: 'draw-together:ready' },
          origin: location.origin,
          source: frame.contentWindow,
        }));
      });
    } finally {
      frame.contentWindow!.postMessage = raw;
    }
    const init = posted.find(([m]) => (m as { type?: string }).type === 'draw-together:init');
    expect(init).toBeTruthy();
    expect(init![0]).toMatchObject({ userId: '', displayName: 'Anonim', avatarColor: '#2d9cdb' });
  });

  it('isim kaynağı yokken chess:participants sayfa sözleşme fallback isimlerini kullanır', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    // Geçersiz room-update'ler isim tablosunu DEĞİŞTİRMEZ (hata da üretmez)
    await serverPush('voice:room-update', null);
    await serverPush('voice:room-update', 'dizge');
    await serverPush('voice:room-update', { channelId: 'voice-9', peers: [{ userId: 'user-2', displayName: 'Sahte' }] });

    const frame = container.querySelector('iframe')!;
    const posted: Array<[unknown, string]> = [];
    const raw = frame.contentWindow!.postMessage;
    frame.contentWindow!.postMessage = (msg: unknown, origin: string) => { posted.push([msg, origin]); };
    try {
      await serverPush('chess:started', { state: { whiteUserId: 'user-1', blackUserId: 'user-2' } });
    } finally {
      frame.contentWindow!.postMessage = raw;
    }
    expect(posted.length).toBe(1);
    expect(posted[0][0]).toMatchObject({
      type: 'chess:participants',
      participants: [
        { userId: 'user-2', name: 'Siyah' },   // sayfa sözleşme fallback'i
        { userId: 'user-1', name: 'Beyaz' },
      ],
    });
  });

  it('activity:error mesajı dizge değilse genel hata metni (tr) gösterilir', async () => {
    currentChannel = voice();
    inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:error', { message: 42 });
    expect(container.textContent).toContain('Aktivite hatası');
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    // hata sonrası gerçek durum sorgulanır (resync)
    expect(socketEmit).toHaveBeenCalledWith('activity:list', { channelId: 'voice-1' });
  });

  it('participants_updated geçersiz yük veya başka kanalla sessizce yok sayılır', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    await serverPush('activity:participants_updated', null);
    await serverPush('activity:participants_updated', 'dizge');
    await serverPush('activity:participants_updated', { channelId: 'voice-9', participants: [] });
    expect(container.querySelector('iframe')).toBeTruthy();
  });

  it('activity:ended geçersiz yük veya başka kanalda yıkım yapmaz', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    await serverPush('activity:ended', null);
    await serverPush('activity:ended', { channelId: 'voice-9' });
    expect(container.querySelector('iframe')).toBeTruthy();
  });

  it('activity:list_result geçersiz yükte yok sayılır; aktifken çift mount yapmaz', async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:list_result', null);
    await serverPush('activity:list_result', 'dizge');
    expect(container.querySelector('iframe')).toBeFalsy();

    await serverPush('activity:started', STARTED_CHESS);
    await serverPush('activity:list_result', { ...STARTED_CHESS, sessionId: 'sess-222' });
    expect(container.querySelector('iframe')).toBeTruthy();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('session=sess-111');
  });

  it("Ayrıl: kanal kaydı çözülemezse emit ve yıkım yapılmaz", async () => {
    currentChannel = voice();
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', STARTED_CHESS);
    BridgeRegistry.register('getCurrentChannel', () => null);
    const btn = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent === 'Ayrıl')!;
    await act(() => { btn.click(); });
    expect(socketEmit).not.toHaveBeenCalledWith('activity:leave', expect.anything());
    expect(container.querySelector('iframe')).toBeTruthy();
  });

  it('bridge:socket-reconnected: aynı örnek kısa devre; yeni örnek yeniden bağlanır', async () => {
    currentChannel = voice();
    render(ActivityHostPanel);
    await act(() => {});
    const bindCountBefore = socket.on.mock.calls.length;

    // 1) AYNI socket örneği — yeniden abonelik yok, yalnız resync
    await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-reconnected')); });
    expect(socket.on.mock.calls.length).toBe(bindCountBefore);
    expect(socketEmit).toHaveBeenCalledWith('activity:list', { channelId: 'voice-1' });

    // 2) YENİ socket örneği (yeniden bağlanma) — eskiler çözülür, yeniye bağlanır
    const handlers2 = new Map<string, (...args: unknown[]) => void>();
    const socket2 = {
      emit: socketEmit,
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => { handlers2.set(event, handler); }),
      off: vi.fn((event: string) => { handlers2.delete(event); }),
    };
    BridgeRegistry.register('socket', socket2 as never);
    await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-reconnected')); });
    expect(socket2.on).toHaveBeenCalled();
    expect(socket.off).toHaveBeenCalled();

    // Yeni örnekten gelen yayın panele ulaşır:
    const push = handlers2.get('activity:started')!;
    await act(() => { push(STARTED_CHESS); });
    expect(document.querySelector('iframe')).toBeTruthy();

    // 3) socket kaydı boşken (null) — dinleyiciler çözülür, hata üretilmez
    BridgeRegistry.register('socket', null as never);
    await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-reconnected')); });
    expect(socket2.off).toHaveBeenCalled();
  });
});
