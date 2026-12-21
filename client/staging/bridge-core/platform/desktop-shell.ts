/**
 * P8: the desktop shell as a port — what the web client needs from a desktop
 * host, independent of which host provides it.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P8-STATUS.md). The client
 * still reads `window.electronBridge` / `window.bridgeUpdater` directly
 * (`desktop-deeplink.ts`, `desktop-updater.ts`); neither is changed here.
 *
 * Why a port: ADR-0014 D2 keeps Electron; the 2026-11-11 request names Tauri 2.
 * That is an owner decision (docs/p7-p10-offline/DESKTOP-SHELL-DECISION.md), and
 * this file takes no side. It records the complete surface the client uses today
 * — 4 calls on `electronBridge`, 4 on `bridgeUpdater` — as one interface. Under
 * either option the client would depend on this interface only:
 *   - Electron (current): `electronDesktopShell()` below wraps the existing preload API.
 *   - Tauri (if chosen): a second factory would implement the same interface over
 *     Tauri's IPC. It is NOT written here: it cannot be built or checked without
 *     the Tauri toolchain, and writing it would pre-empt the decision.
 */

export type DesktopSurface = 'voice-check' | 'system-health';
export type Unsubscribe = () => void;

/** Mirrors `BridgeUpdateState` in `desktop-updater.ts`; opaque to this port. */
export type DesktopUpdateState = Record<string, unknown> & { phase: string };

export interface DesktopShellPort {
  /** Host identifier for diagnostics; never used for behaviour. */
  readonly host: string;
  onDeepLink(listener: (url: string) => void): Unsubscribe;
  notify(title: string, body: string): void;
  onNotificationsToggle(listener: (enabled: boolean) => void): void;
  onOpenSurface(listener: (surface: DesktopSurface) => void): Unsubscribe;
  /** Null when the host has no updater (unpackaged or disabled builds). */
  readonly updater: {
    getStatus(): Promise<DesktopUpdateState>;
    check(): Promise<DesktopUpdateState>;
    install(): Promise<DesktopUpdateState>;
    onStatus(listener: (state: DesktopUpdateState) => void): Unsubscribe;
  } | null;
}

interface ElectronBridgeLike {
  onDeepLink?: (cb: (url: string) => void) => unknown;
  notify?: (title: string, body: string) => void;
  onNotificationsToggle?: (cb: (enabled: boolean) => void) => void;
  onOpenSurface?: (cb: (surface: DesktopSurface) => void) => unknown;
}

interface ElectronUpdaterLike {
  getStatus?: () => Promise<DesktopUpdateState>;
  check?: () => Promise<DesktopUpdateState>;
  install?: () => Promise<DesktopUpdateState>;
  onStatus?: (cb: (state: DesktopUpdateState) => void) => unknown;
}

export interface DesktopGlobals {
  electronBridge?: ElectronBridgeLike;
  bridgeUpdater?: ElectronUpdaterLike;
}

const NOOP: Unsubscribe = () => undefined;
const asUnsubscribe = (value: unknown): Unsubscribe => (typeof value === 'function' ? (value as Unsubscribe) : NOOP);
const isFunction = (value: unknown): boolean => typeof value === 'function';

/**
 * The Electron implementation over the existing preload API. Returns null when
 * the page is not running in the Electron shell or the bridge is incomplete: a
 * partial bridge is not treated as a desktop host.
 */
export function electronDesktopShell(globals: DesktopGlobals = globalThis as unknown as DesktopGlobals): DesktopShellPort | null {
  const bridge = globals.electronBridge;
  if (!bridge || !isFunction(bridge.onDeepLink) || !isFunction(bridge.notify)
    || !isFunction(bridge.onNotificationsToggle) || !isFunction(bridge.onOpenSurface)) return null;

  const updater = globals.bridgeUpdater;
  const hasUpdater = Boolean(updater) && isFunction(updater?.getStatus) && isFunction(updater?.check)
    && isFunction(updater?.install) && isFunction(updater?.onStatus);

  return {
    host: 'electron',
    onDeepLink: (listener) => asUnsubscribe(bridge.onDeepLink?.(listener)),
    notify: (title, body) => { bridge.notify?.(String(title), String(body)); },
    onNotificationsToggle: (listener) => { bridge.onNotificationsToggle?.(listener); },
    onOpenSurface: (listener) => asUnsubscribe(bridge.onOpenSurface?.(listener)),
    updater: hasUpdater && updater ? {
      getStatus: () => (updater.getStatus as () => Promise<DesktopUpdateState>)(),
      check: () => (updater.check as () => Promise<DesktopUpdateState>)(),
      install: () => (updater.install as () => Promise<DesktopUpdateState>)(),
      onStatus: (listener) => asUnsubscribe(updater.onStatus?.(listener)),
    } : null,
  };
}
