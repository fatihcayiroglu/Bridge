/**
 * P8: capability adapter for the clients that exist today — browser, Electron
 * desktop and the Capacitor shell — built from the same markers the client
 * already uses (`window.Capacitor`, `window.electronBridge`, `window.bridgeUpdater`).
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P8-STATUS.md). Nothing
 * calls `browserPlatformAdapter()` yet; existing platform checks are unchanged.
 * Every probe reports only what can be observed from script. None of them has
 * been exercised on a real device or desktop build.
 *
 * The globals object is a parameter (default `globalThis`) so the adapter has no
 * hidden dependency and can be tested without a DOM.
 *
 * Deliberate omissions:
 *   - `callIntegration`, `backgroundAudio`, `biometricUnlock`: no implementation
 *     exists on these platforms, so there is no probe and they are `unavailable`.
 *   - `encryptedLocalDatabase`: the local-first store encrypts records, but only
 *     the iOS Capacitor build keeps its key in the OS keystore. It is reported
 *     together with `secureKeyStorage`, not on its own.
 */
import type { PlatformAdapter, PlatformKind } from './capabilities.ts';

interface CapacitorLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

export interface PlatformGlobals {
  Capacitor?: CapacitorLike;
  electronBridge?: { onDeepLink?: unknown };
  bridgeUpdater?: { check?: unknown };
  navigator?: { serviceWorker?: unknown; mediaDevices?: { getDisplayMedia?: unknown } };
  PushManager?: unknown;
  indexedDB?: unknown;
}

const isFunction = (value: unknown): boolean => typeof value === 'function';

/** Capacitor wins over Electron: a native mobile shell never carries the desktop bridge. */
export function detectPlatformKind(globals: PlatformGlobals): PlatformKind {
  try {
    if (globals.Capacitor?.isNativePlatform?.() === true) return 'mobile-capacitor';
  } catch {
    // A broken Capacitor global is treated as "not native"; probes will then report little.
  }
  if (globals.electronBridge) return 'desktop-electron';
  return 'web';
}

export function browserPlatformAdapter(globals: PlatformGlobals = globalThis as unknown as PlatformGlobals): PlatformAdapter {
  const kind = detectPlatformKind(globals);
  const pluginAvailable = (name: string): boolean => globals.Capacitor?.isPluginAvailable?.(name) === true;
  // The same condition `local-first/ios-crypto.ts` uses before it selects the native key vault.
  const nativeKeyVault = (): boolean =>
    kind === 'mobile-capacitor' && globals.Capacitor?.getPlatform?.() === 'ios' && pluginAvailable('BridgeLocalFirstCrypto');

  return {
    kind,
    probes: {
      secureKeyStorage: nativeKeyVault,
      encryptedLocalDatabase: () => nativeKeyVault() && globals.indexedDB !== undefined && globals.indexedDB !== null,
      webPush: () => kind !== 'mobile-capacitor'
        && globals.navigator?.serviceWorker !== undefined && globals.navigator?.serviceWorker !== null
        && isFunction(globals.PushManager),
      nativePush: () => kind === 'mobile-capacitor' && pluginAvailable('PushNotifications'),
      deepLinks: () => (kind === 'desktop-electron' && isFunction(globals.electronBridge?.onDeepLink))
        || (kind === 'mobile-capacitor' && pluginAvailable('App')),
      screenShare: () => isFunction(globals.navigator?.mediaDevices?.getDisplayMedia),
      appUpdate: () => kind === 'desktop-electron' && isFunction(globals.bridgeUpdater?.check),
    },
  };
}
