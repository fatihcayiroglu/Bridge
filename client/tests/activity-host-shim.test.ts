// client/tests/activity-host-shim.test.ts
// ════════════════════════════════════════════════════════════════════════════
// ACTIVITY KONAK SHIM — mount yaşam döngüsü testleri (Round 8)
// ════════════════════════════════════════════════════════════════════════════
// Kapsam:
//   · `bridge:socket-ready` sinyali → bootstrap → mount (ADR-0008 deseni)
//   · readyState 'loading' → mount DOMContentLoaded'a ertelenir
//   · hedef çözümü: açık hedef > #voice-view > gövde fallback
//   · çift mount koruması ve unmount (kayısızken hata yok)
//
// NOT (test sırası): shim modülü `bridge:socket-ready` dinleyicisini
// `{ once: true }` ile kurar; bu yüzden sinyal yolu yalnız İLK testte
// kullanılabilir. 'loading' dalı, taze modül örneği (vi.resetModules +
// dinamik import) ile ayrı bir dinleyici kurarak sınanır.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup } from '@testing-library/svelte';
import {
  mountActivityHostPanel,
  unmountActivityHostPanel,
} from '../js/core/activity-host-svelte.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.js';

let currentChannel: { _id: string; type: string } | null = null;

function registerShell(inVoice = false): void {
  BridgeRegistry.register('getCurrentChannel', () => currentChannel);
  BridgeRegistry.register('getCurrentServer', () => ({ _id: 'server-1' }));
  BridgeRegistry.register('getMe', () => ({ _id: 'user-1', displayName: 'Ali' }));
  BridgeRegistry.register('rtc', { isInVoice: () => inVoice } as never);
  BridgeRegistry.register('socket', {
    emit: vi.fn(), on: vi.fn(), off: vi.fn(),
  } as never);
}

beforeEach(() => {
  currentChannel = null;
  vi.clearAllMocks();
  registerShell();
});

afterEach(() => {
  unmountActivityHostPanel();
  cleanup();
  document.getElementById('activity-host-root')?.remove();
  document.getElementById('voice-view')?.remove();
});

describe('activity-host-svelte — mount shim', () => {
  it('bridge:socket-ready sinyali paneli bağlar (gövde fallback hedefi)', async () => {
    currentChannel = { _id: 'voice-1', type: 'voice' };
    BridgeRegistry.register('rtc', { isInVoice: () => true } as never);

    // jsdom'da readyState 'complete' → bootstrap doğrudan mount eder.
    expect(document.readyState).toBe('complete');
    await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-ready')); });

    // #voice-view yok → gövdeye activity-host-root düşer; panel launcher gösterir.
    const root = document.getElementById('activity-host-root');
    expect(root).toBeTruthy();
    expect(root!.querySelector('[data-activity-host="launcher"]')).toBeTruthy();
  });

  it('açık hedef verilince panel oraya bağlanır; ikinci mount çağrısı no-op', async () => {
    currentChannel = { _id: 'voice-1', type: 'voice' };
    BridgeRegistry.register('rtc', { isInVoice: () => true } as never);

    const target = document.createElement('div');
    document.body.appendChild(target);
    mountActivityHostPanel(target);
    mountActivityHostPanel(target);   // çift mount koruması
    expect(target.querySelectorAll('[data-activity-host="launcher"]').length).toBe(1);
    expect(document.getElementById('activity-host-root')).toBeFalsy();
  });

  it('#voice-view varsa panel oraya bağlanır', async () => {
    currentChannel = { _id: 'voice-1', type: 'voice' };
    BridgeRegistry.register('rtc', { isInVoice: () => true } as never);

    const voiceView = document.createElement('div');
    voiceView.id = 'voice-view';
    document.body.appendChild(voiceView);
    mountActivityHostPanel();
    expect(voiceView.querySelector('[data-activity-host="launcher"]')).toBeTruthy();
    expect(document.getElementById('activity-host-root')).toBeFalsy();
  });

  it("unmount paneli DOM'dan kaldırır; kayıtsızken hata vermez", async () => {
    currentChannel = { _id: 'voice-1', type: 'voice' };
    BridgeRegistry.register('rtc', { isInVoice: () => true } as never);

    mountActivityHostPanel();
    expect(document.getElementById('activity-host-root')).toBeTruthy();
    unmountActivityHostPanel();
    expect(document.querySelector('[data-activity-host="launcher"]')).toBeFalsy();
    expect(() => unmountActivityHostPanel()).not.toThrow();
  });

  it("readyState 'loading' ise mount DOMContentLoaded sonrasına ertelenir", async () => {
    // Taze modül örneği: once-dinleyici yeni kurulur; taze registry'ye
    // kayıtlar bu test içinde yapılır (resetModules sonrası tablo boş).
    vi.resetModules();
    const reg = await import('../js/core/bridge-registry.js');
    reg.BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'voice-1', type: 'voice' }));
    reg.BridgeRegistry.register('getCurrentServer', () => ({ _id: 'server-1' }));
    reg.BridgeRegistry.register('getMe', () => ({ _id: 'user-1' }));
    reg.BridgeRegistry.register('rtc', { isInVoice: () => true } as never);
    reg.BridgeRegistry.register('socket', { emit: vi.fn(), on: vi.fn(), off: vi.fn() } as never);

    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
    const mod = await import('../js/core/activity-host-svelte.ts');
    try {
      await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-ready')); });
      // Henüz mount YOK — DOMContentLoaded bekleniyor.
      expect(document.getElementById('activity-host-root')).toBeFalsy();

      await act(() => { document.dispatchEvent(new Event('DOMContentLoaded')); });
      const root = document.getElementById('activity-host-root');
      expect(root).toBeTruthy();
      expect(root!.querySelector('[data-activity-host="launcher"]')).toBeTruthy();
    } finally {
      Reflect.deleteProperty(document, 'readyState');
      mod.unmountActivityHostPanel();
    }
    expect(document.readyState).toBe('complete');   // hazır-durum geri yüklendi
  });
});
