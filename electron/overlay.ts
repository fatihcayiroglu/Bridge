// electron/overlay.ts
//
// P8-05 — anti-cheat-friendly, OUT-OF-PROCESS voice overlay.
//
// This is an ordinary desktop window that the OS composites above a borderless
// (windowed full-screen) game. It never touches the game: no DLL injection, no
// graphics hooks, no process memory access, no screen capture, no keyboard or
// mouse hooks, no native modules. Exclusive full-screen games cover it.
//
// `setIgnoreMouseEvents(true)` is called WITHOUT `{ forward: true }` on purpose:
// forwarding makes Electron install a low-level mouse hook on Windows.
//
// OFF by default. The window exists only while the user has opted in AND is in a
// voice channel; otherwise it is destroyed.

import { BrowserWindow, ipcMain, session } from 'electron';
import path from 'path';
import { pathToFileURL } from 'url';
import { isTrustedIpcSender } from './ipcSecurity';
import {
  readOverlayOptInOrigin, sanitizeOverlayModel, writeOverlayOptInOrigin, type OverlayModel,
} from './overlayModel';

export const OVERLAY_PARTITION = 'bridge-overlay';

/** Click-through and always-on-top are dependable only on these platforms. */
const SUPPORTED_PLATFORMS: readonly string[] = ['win32', 'darwin'];

export interface OverlayState {
  supported: boolean;
  enabled: boolean;
}

export interface OverlayDeps {
  experimental: boolean;
  platform: string;
  settingsFile: () => string;
  getAppOrigin: () => string | null;
  getMainWindow: () => BrowserWindow | null;
  preloadPath: string;
  pagePath: string;
}

export interface OverlayController {
  getState(): OverlayState;
  setEnabled(enabled: boolean): OverlayState;
  clear(): void;
  /** Hide the overlay when the page that fed it goes away. */
  watchMainWindow(win: BrowserWindow): void;
}

type SenderEvent = Electron.IpcMainEvent | Electron.IpcMainInvokeEvent;

export function createOverlayController(deps: OverlayDeps): OverlayController {
  const supported = deps.experimental && SUPPORTED_PLATFORMS.includes(deps.platform);
  let optInOrigin: string | null | undefined;
  let model: OverlayModel = { participants: [] };
  let overlay: BrowserWindow | null = null;
  let loaded = false;
  let sessionLocked = false;

  function isEnabled(): boolean {
    if (!supported) return false;
    if (optInOrigin === undefined) optInOrigin = readOverlayOptInOrigin(deps.settingsFile());
    return optInOrigin !== null && optInOrigin === deps.getAppOrigin();
  }

  const getState = (): OverlayState => ({ supported, enabled: isEnabled() });

  /** The overlay's own in-memory session: no permissions, no network. */
  function lockSession(): void {
    if (sessionLocked) return;
    const allowedUrls = new Set([deps.pagePath, ...['overlay.css', 'overlay.js'].map(file => path.join(path.dirname(deps.pagePath), file))]
      .map(file => pathToFileURL(file).href));
    const own = session.fromPartition(OVERLAY_PARTITION);
    own.setPermissionRequestHandler((_contents: unknown, _permission: string, callback: (allowed: boolean) => void) => callback(false));
    own.setPermissionCheckHandler(() => false);
    own.webRequest.onBeforeRequest((details: { url: string }, callback: (response: { cancel: boolean }) => void) => {
      callback({ cancel: !allowedUrls.has(details.url) });
    });
    sessionLocked = true;
  }

  function destroyOverlay(): void {
    const win = overlay;
    overlay = null;
    loaded = false;
    if (win && !win.isDestroyed()) win.destroy();
  }

  function createOverlay(): void {
    lockSession();
    const win = new BrowserWindow({
      x: 16,
      y: 48,
      width: 240,
      height: 700,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      title: 'Bridge overlay',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        devTools: false,
        backgroundThrottling: false,
        partition: OVERLAY_PARTITION,
        preload: deps.preloadPath,
      },
    });
    overlay = win;
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event: Electron.Event) => event.preventDefault());
    win.webContents.on('will-frame-navigate', (event: Electron.Event) => event.preventDefault());
    win.webContents.on('will-attach-webview', (event: Electron.Event) => event.preventDefault());
    win.webContents.on('render-process-gone', () => { if (overlay === win) destroyOverlay(); });
    win.webContents.once('did-finish-load', () => {
      if (overlay !== win) return;
      if (!isEnabled()) { destroyOverlay(); return; }
      loaded = true;
      win.webContents.send('overlay:model', model);
      // Never takes focus away from the game.
      win.showInactive();
    });
    win.on('closed', () => {
      if (overlay !== win) return;
      overlay = null;
      loaded = false;
    });
    void win.loadFile(deps.pagePath).catch(() => { if (overlay === win) destroyOverlay(); });
  }

  function sync(): void {
    if (!isEnabled() || model.participants.length === 0) {
      destroyOverlay();
      return;
    }
    if (!overlay) createOverlay();
    else if (loaded) overlay.webContents.send('overlay:model', model);
  }

  /** Only the Bridge page in the main window may read or drive the overlay. */
  function isMainWindowSender(event: SenderEvent): boolean {
    const contents = deps.getMainWindow()?.webContents;
    return Boolean(contents && event.sender === contents && event.senderFrame &&
      event.senderFrame === contents.mainFrame && isTrustedIpcSender(event));
  }

  ipcMain.handle('overlay:get-state', (event: Electron.IpcMainInvokeEvent) => {
    if (!isMainWindowSender(event)) throw new Error('Untrusted IPC sender');
    return getState();
  });

  ipcMain.on('overlay:update', (event: Electron.IpcMainEvent, payload: unknown) => {
    if (!isMainWindowSender(event) || !isEnabled()) return;
    const next = sanitizeOverlayModel(payload);
    if (!next || JSON.stringify(next) === JSON.stringify(model)) return;
    model = next;
    sync();
  });

  function reset(): void {
    model = { participants: [] };
    destroyOverlay();
  }

  return {
    getState,
    setEnabled(enabled): OverlayState {
      if (!supported || !deps.getAppOrigin()) return getState();
      const next = enabled ? deps.getAppOrigin() : null;
      if (!enabled) {
        optInOrigin = null;
        reset();
      }
      try {
        writeOverlayOptInOrigin(deps.settingsFile(), next);
        optInOrigin = next;
      } finally {
        const contents = deps.getMainWindow()?.webContents;
        if (contents && !contents.isDestroyed()) contents.send('overlay:state', getState());
      }
      return getState();
    },
    clear: reset,
    watchMainWindow(win: BrowserWindow): void {
      const clearCurrent = (): void => { if (deps.getMainWindow() === win) reset(); };
      // `did-navigate` covers reload and server change, not in-page routing.
      win.webContents.on('did-navigate', clearCurrent);
      win.webContents.on('render-process-gone', clearCurrent);
      win.on('closed', clearCurrent);
    },
  };
}
