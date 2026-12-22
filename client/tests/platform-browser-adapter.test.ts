// P8: capability adapter for browser / Electron / Capacitor. TEST_PREPARED_NOT_RUN
// at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Globals are
// hand-built objects; nothing here is evidence about a real platform.
import { describe, expect, it } from 'vitest';
import { browserPlatformAdapter, detectPlatformKind, type PlatformGlobals } from '../staging/bridge-core/platform/browser-adapter.ts';
import { detectCapabilities } from '../staging/bridge-core/platform/capabilities.ts';

const capacitor = (platform: string, plugins: string[]): PlatformGlobals['Capacitor'] => ({
  isNativePlatform: () => true,
  getPlatform: () => platform,
  isPluginAvailable: (name: string) => plugins.includes(name),
});

const available = async (globals: PlatformGlobals): Promise<string[]> => {
  const snapshot = await detectCapabilities(browserPlatformAdapter(globals));
  return Object.entries(snapshot.capabilities).filter(([, state]) => state === 'available').map(([name]) => name).sort();
};

describe('detectPlatformKind', () => {
  it('distinguishes web, Electron and the Capacitor shell', () => {
    expect(detectPlatformKind({})).toBe('web');
    expect(detectPlatformKind({ electronBridge: {} })).toBe('desktop-electron');
    expect(detectPlatformKind({ Capacitor: capacitor('android', []) })).toBe('mobile-capacitor');
    expect(detectPlatformKind({ Capacitor: capacitor('ios', []), electronBridge: {} })).toBe('mobile-capacitor');
  });

  it('a web page that merely loads the Capacitor script is not a native shell', () => {
    expect(detectPlatformKind({ Capacitor: { isNativePlatform: () => false } })).toBe('web');
    expect(detectPlatformKind({ Capacitor: {} })).toBe('web');
  });

  it('a throwing Capacitor global is not treated as native', () => {
    expect(detectPlatformKind({ Capacitor: { isNativePlatform: () => { throw new Error('bridge'); } } })).toBe('web');
  });
});

describe('browserPlatformAdapter', () => {
  it('a bare environment has no capability', async () => {
    expect(await available({})).toEqual([]);
  });

  it('browser: web push needs a service worker and PushManager; screen share needs getDisplayMedia', async () => {
    const full: PlatformGlobals = {
      navigator: { serviceWorker: {}, mediaDevices: { getDisplayMedia: () => undefined } },
      PushManager: function PushManager() { /* constructor stand-in */ },
    };
    expect(await available(full)).toEqual(['screenShare', 'webPush']);
    expect(await available({ navigator: { serviceWorker: {} } })).toEqual([]);
    expect(await available({ PushManager: full.PushManager })).toEqual([]);
  });

  it('Electron: deep links and updates come from the preload bridges', async () => {
    const globals: PlatformGlobals = { electronBridge: { onDeepLink: () => undefined }, bridgeUpdater: { check: () => undefined } };
    expect(await available(globals)).toEqual(['appUpdate', 'deepLinks']);
    expect(await available({ electronBridge: {}, bridgeUpdater: {} })).toEqual([]);
    // The updater bridge without the desktop shell is not an update capability.
    expect(await available({ bridgeUpdater: { check: () => undefined } })).toEqual([]);
  });

  it('Capacitor iOS with the key-vault plugin: secure keys and an encrypted database', async () => {
    const globals: PlatformGlobals = {
      Capacitor: capacitor('ios', ['BridgeLocalFirstCrypto', 'PushNotifications', 'App']), indexedDB: {},
    };
    expect(await available(globals)).toEqual(['deepLinks', 'encryptedLocalDatabase', 'nativePush', 'secureKeyStorage']);
  });

  it('secure key storage is not claimed on Android, without the plugin, or without a database', async () => {
    expect(await available({ Capacitor: capacitor('android', ['BridgeLocalFirstCrypto']), indexedDB: {} })).toEqual([]);
    expect(await available({ Capacitor: capacitor('ios', []), indexedDB: {} })).toEqual([]);
    expect(await available({ Capacitor: capacitor('ios', ['BridgeLocalFirstCrypto']) })).toEqual(['secureKeyStorage']);
  });

  it('the Capacitor shell reports native push, never web push', async () => {
    const globals: PlatformGlobals = {
      Capacitor: capacitor('android', ['PushNotifications']),
      navigator: { serviceWorker: {} }, PushManager: () => undefined,
    };
    expect(await available(globals)).toEqual(['nativePush']);
  });

  it('never claims call integration, background audio or biometric unlock', async () => {
    const snapshot = await detectCapabilities(browserPlatformAdapter({
      Capacitor: capacitor('ios', ['BridgeLocalFirstCrypto', 'PushNotifications', 'App']), indexedDB: {},
    }));
    expect(snapshot.capabilities).toMatchObject({ callIntegration: 'unavailable', backgroundAudio: 'unavailable', biometricUnlock: 'unavailable' });
  });

  it('defaults to the real globals without throwing', async () => {
    const snapshot = await detectCapabilities(browserPlatformAdapter());
    expect(['web', 'desktop-electron', 'mobile-capacitor']).toContain(snapshot.kind);
  });
});
