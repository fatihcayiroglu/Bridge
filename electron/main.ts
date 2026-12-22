// electron/main.ts
//
// Bridge desktop — a native client for a Bridge server: deep links (bridge://),
// system tray, native notifications, user-controlled start with Windows, updates.
//
// ── Final21 Phase 12: CLIENT, NOT BUNDLED SERVER ─────────────────────────────
// This process used to spawn a bundled copy of the Bridge server on 127.0.0.1:3001.
// Measured on an installed build: the copy shipped without node_modules, database
// or secrets, crashed on `Cannot find module 'dotenv/config'`, and the window stayed
// empty. A Bridge server needs PostgreSQL and operator secrets; a consumer install
// cannot provide them. The desktop app now opens the server the user connects to
// (desktopSettings.ts), like other self-hosted chat clients.

import {
  app, BrowserWindow, dialog, shell, Menu, Tray,
  Notification, nativeImage, session, ipcMain, net,
} from 'electron';
import {
  checkForBridgeUpdates,
  installDownloadedUpdate,
  setupBridgeAutoUpdater,
  teardownBridgeAutoUpdater,
} from './updater';
import path from 'path';
import { pathToFileURL } from 'url';
import { mkdirSync } from 'node:fs';
import { getAppOrigin, isAllowedExternalUrl, isSameAppOrigin, setAppOrigin } from './navigationPolicy';
import { nativeText, normalizeNativeLocale, type NativeTextKey } from './nativeLocale';
import { ipcSenderUrl, isTrustedIpcSender } from './ipcSecurity';
import { normalizeServerUrl, readDesktopSettings, writeDesktopSettings, type ServerUrlRejection } from './desktopSettings';
import { createOverlayController } from './overlay';
import { DesktopCoreSessions, desktopCoreAccountKey, desktopCoreOriginKey } from './bridge-core/desktopSessions';
import { BridgeCoreSidecar } from './bridge-core/sidecar';

let mainWindow: BrowserWindow | null = null;
let connectWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayNotificationsEnabled = true;
let isQuitting = false;
let backgroundNoticeShown = false;

const DEEP_LINK_SCHEME = 'bridge';
const APP_USER_MODEL_ID = 'com.bridge.desktop';
/** Passed by the "Start with Windows" login item: start in the tray, not in the user's face. */
const BACKGROUND_ARG = '--background';
const SERVER_PROBE_TIMEOUT_MS = 8_000;

/** electron/ in both layouts: compiled code runs from electron/dist, tests load electron/*.ts. */
const APP_ROOT = path.basename(__dirname) === 'dist' ? path.join(__dirname, '..') : __dirname;
const assetPath = (file: string): string => path.join(APP_ROOT, 'assets', file);
const connectPagePath = (): string => path.join(APP_ROOT, 'static', 'connect.html');
const settingsFile = (): string => path.join(app.getPath('userData'), 'desktop-settings.json');
const desktopCoreSupported = (process.platform === 'linux' || process.platform === 'win32') &&
  (process.arch === 'x64' || process.arch === 'arm64');

const desktopCore = new DesktopCoreSessions({
  async verify(origin, authorization, signal) {
    const response = await net.fetch(`${origin}/api/me`, {
      headers: { authorization, accept: 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS)]),
    });
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json')) return null;
    const reader = response.body?.getReader();
    if (!reader) return null;
    const bytes: Buffer[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 64 * 1024) return null;
        bytes.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const profile: unknown = JSON.parse(Buffer.concat(bytes).toString('utf8'));
    return profile && typeof profile === 'object' && '_id' in profile && typeof profile._id === 'string'
      ? profile._id
      : null;
  },
  create(account) {
    const storage = path.join(app.getPath('userData'), 'bridge-core');
    mkdirSync(storage, { recursive: true, mode: 0o700 });
    const binaryDirectory = app.isPackaged
      ? path.join(process.resourcesPath, 'bridge-core')
      : path.join(APP_ROOT, '.bridge-native', `${process.platform}-${process.arch}`);
    return new BridgeCoreSidecar({
      binary: path.join(binaryDirectory, process.platform === 'win32' ? 'bridge-core-sidecar.exe' : 'bridge-core-sidecar'),
      database: path.join(storage, `${desktopCoreOriginKey(account.origin)}.sqlite`),
      accountId: desktopCoreAccountKey(account),
    });
  },
  report(kind) {
    console.warn(`[bridge-core] ${kind} could not be completed`);
  },
});

function shellText(key: NativeTextKey, vars: Record<string, string | number> = {}): string {
  const locale = typeof app.getLocale === 'function' ? app.getLocale() : process.env.BRIDGE_LOCALE;
  return nativeText(key, vars, locale);
}

function openExternalSafely(url: string): void {
  if (!isAllowedExternalUrl(url)) {
    console.warn('[navigation] Unsafe external URL scheme rejected:', url);
    return;
  }
  void shell.openExternal(url).catch(() => { /* harici acilamadi — yut */ });
}

// ─── DEEP LINK PROTOCOL ───────────────────────────────────────
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
}

// Geçerli bridge:// yolu kalıpları
const DEEPLINK_PATTERNS: RegExp[] = [
  /^bridge:\/\/servers\/([a-zA-Z0-9_-]{1,64})$/,
  /^bridge:\/\/channels\/([a-zA-Z0-9_-]{1,64})$/,
  /^bridge:\/\/invite\/([a-zA-Z0-9_-]{1,32})$/,
];

function deepLinkFromArgv(argv: readonly string[]): string | null {
  return argv.find((a) => a.startsWith(`${DEEP_LINK_SCHEME}://`)) ?? null;
}

/**
 * A link that launched the app (cold start) arrives in process.argv, before any
 * window exists. It used to be dropped: only `second-instance` links were read.
 * Links wait here until the Bridge page has loaded.
 */
let pendingDeepLink: string | null = deepLinkFromArgv(process.argv);
let appPageLoaded = false;

function handleDeepLink(url: string): void {
  const isAllowed = DEEPLINK_PATTERNS.some((pattern) => pattern.test(url));
  if (!isAllowed) {
    console.warn('[deeplink] Geçersiz veya izinsiz URL reddedildi:', url);
    return;
  }
  if (!mainWindow || !appPageLoaded) {
    pendingDeepLink = url;
    return;
  }
  pendingDeepLink = null;
  // Delivered over IPC; preload.ts holds it until the web app subscribes, so a
  // link is not lost when the app boots after the page's load event.
  mainWindow.webContents.send('desktop:deeplink', url);
}

function revealMainWindow(): void {
  const win = mainWindow ?? connectWindow;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Windows: single instance — a second launch focuses the running app.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event: Electron.Event, argv: string[]) => {
    revealMainWindow();
    const url = deepLinkFromArgv(argv);
    if (url) handleDeepLink(url);
  });
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

// ─── START WITH WINDOWS (USER-CONTROLLED, OFF BY DEFAULT) ─────
export function isStartWithWindowsEnabled(): boolean {
  if (process.platform !== 'win32') return false;
  return app.getLoginItemSettings({ args: [BACKGROUND_ARG] }).openAtLogin === true;
}

export function setStartWithWindows(enabled: boolean): void {
  if (process.platform !== 'win32') return;
  app.setLoginItemSettings({ openAtLogin: enabled, args: [BACKGROUND_ARG] });
}

// ─── SYSTEM TRAY ─────────────────────────────────────────────
function createTray(): void {
  const icon = nativeImage.createFromPath(assetPath('tray.png'));
  tray = new Tray(icon.isEmpty?.() ? nativeImage.createFromPath(assetPath('icon.png')) : icon);
  tray.setToolTip('Bridge');
  tray.on('click', () => revealMainWindow());
  updateTrayMenu();
}

function initializeTray(): void {
  try {
    createTray();
  } catch (error) {
    if (process.platform !== 'linux') throw error;
    const failedTray = tray;
    tray = null;
    failedTray?.destroy();
    console.warn('[tray] Linux tray could not be initialized', error);
  }
}

function updateTrayMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    { label: shellText('openBridge'), click: () => revealMainWindow() },
    { type: 'separator' },
    {
      label: shellText('notifications'),
      type: 'checkbox',
      checked: trayNotificationsEnabled,
      click: (item: Electron.MenuItem) => {
        trayNotificationsEnabled = item.checked === true;
        mainWindow?.webContents.send('tray:notifications-toggle', item.checked);
      },
    },
    { type: 'separator' },
    {
      label: shellText('voiceDiagnostics'),
      click: () => {
        revealMainWindow();
        mainWindow?.webContents.send('tray:open-surface', 'voice-check');
      },
    },
    {
      label: shellText('systemStatus'),
      click: () => {
        revealMainWindow();
        mainWindow?.webContents.send('tray:open-surface', 'system-health');
      },
    },
    { type: 'separator' },
    { label: shellText('checkUpdates'), click: () => { void checkForBridgeUpdates(true); } },
    { label: shellText('installRestart'), click: () => { installDownloadedUpdate(); } },
    { type: 'separator' },
    { label: shellText('changeServer'), click: () => openConnectWindow() },
  ];
  const overlay = overlayController.getState();
  if (overlay.supported && getAppOrigin()) {
    template.push({
      label: shellText('voiceOverlay'),
      type: 'checkbox',
      checked: overlay.enabled,
      click: (item: Electron.MenuItem) => {
        try {
          overlayController.setEnabled(item.checked === true);
        } catch (err) {
          console.error('[overlay] Could not save preference:', err);
          updateTrayMenu();
        }
      },
    });
  }
  if (process.platform === 'win32') {
    template.push({
      label: shellText('startWithWindows'),
      type: 'checkbox',
      checked: isStartWithWindowsEnabled(),
      click: (item: Electron.MenuItem) => setStartWithWindows(item.checked === true),
    });
  }
  template.push(
    { type: 'separator' },
    { label: shellText('quit'), click: () => { isQuitting = true; app.quit(); } },
  );

  tray?.setContextMenu(Menu.buildFromTemplate(template));
}

// ─── NATIVE NOTIFICATIONS ─────────────────────────────────────
interface NotifyPayload { title: string; body: string; icon?: string; }

ipcMain.on('bridge:notify', (event: Electron.IpcMainEvent, payload: NotifyPayload) => {
  if (!isTrustedIpcSender(event) || !Notification.isSupported()) return;
  const title = typeof payload?.title === 'string' ? payload.title.slice(0, 160) : '';
  const body = typeof payload?.body === 'string' ? payload.body.slice(0, 1000) : '';
  const n = new Notification({
    title: title || 'Bridge',
    body,
    icon: assetPath('icon.png'),
    silent: false,
  });
  n.on('click', () => revealMainWindow());
  n.show();
});

// ─── CONNECT TO A SERVER ──────────────────────────────────────
const REJECTION_TEXT: Record<ServerUrlRejection, NativeTextKey> = {
  empty: 'connectInvalid',
  invalid: 'connectInvalid',
  insecure: 'connectInsecure',
  credentials: 'connectCredentials',
};

/** True only for a Bridge server: `/api/health/live` answers `{ status: 'ok', check: 'liveness' }`. */
export async function probeBridgeServer(origin: string): Promise<boolean> {
  try {
    const response = await net.fetch(`${origin}/api/health/live`, {
      redirect: 'error',
      signal: AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body = await response.json() as { status?: unknown; check?: unknown };
    return body?.status === 'ok' && body?.check === 'liveness';
  } catch {
    return false;
  }
}

/** The connect IPC answers only the local connect page in the connect window. */
function isConnectPageSender(event: Electron.IpcMainInvokeEvent): boolean {
  if (!connectWindow || event.sender !== connectWindow.webContents) return false;
  const url = ipcSenderUrl(event).split(/[?#]/)[0];
  return url === pathToFileURL(connectPagePath()).href;
}

ipcMain.handle('desktop:connect-context', (event) => {
  if (!isConnectPageSender(event)) throw new Error('Untrusted IPC sender');
  const locale = normalizeNativeLocale(app.getLocale());
  return {
    locale,
    lastOrigin: getAppOrigin(),
    strings: {
      connectTitle: shellText('connectTitle'),
      connectHelp: shellText('connectHelp'),
      connectLabel: shellText('connectLabel'),
      connectButton: shellText('connectButton'),
      connecting: shellText('connecting'),
    },
  };
});

ipcMain.handle('desktop:connect', async (event, address: unknown) => {
  if (!isConnectPageSender(event)) throw new Error('Untrusted IPC sender');
  const normalized = normalizeServerUrl(address);
  if (!normalized.ok) return { ok: false, message: shellText(REJECTION_TEXT[normalized.reason]) };
  if (!(await probeBridgeServer(normalized.origin))) return { ok: false, message: shellText('connectUnreachable') };

  writeDesktopSettings(settingsFile(), { serverOrigin: normalized.origin });
  const changed = normalized.origin !== getAppOrigin();
  setAppOrigin(normalized.origin);
  if (changed && overlayController.getState().supported) updateTrayMenu();
  if (!mainWindow) createMainWindow();
  else if (changed) loadAppOrigin();
  revealMainWindow();
  connectWindow?.close();
  return { ok: true };
});

function openConnectWindow(): void {
  if (connectWindow) {
    connectWindow.show();
    connectWindow.focus();
    return;
  }
  connectWindow = new BrowserWindow({
    width: 520,
    height: 600,
    resizable: false,
    maximizable: false,
    title: 'Bridge',
    backgroundColor: '#0c0e1a',
    autoHideMenuBar: true,
    icon: assetPath('icon.png'),
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      preload: path.join(__dirname, 'connectPreload.js'),
    },
  });
  connectWindow.setMenu(null);
  connectWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  connectWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  const window = connectWindow;
  let revealed = false;
  const reveal = (): void => {
    if (revealed || window.isDestroyed() || connectWindow !== window) return;
    revealed = true;
    window.show();
  };
  // A hidden Wayland page can finish loading without producing first paint.
  // Either successful load or first paint may reveal this exact window once.
  window.once('ready-to-show', reveal);
  window.webContents.once('did-finish-load', reveal);
  void window.loadFile(connectPagePath());
  connectWindow.on('closed', () => { connectWindow = null; });
}

// ─── VOICE OVERLAY (P8-05, OPT-IN, OUT-OF-PROCESS) ────────────
const overlayController = createOverlayController({
  experimental: process.env.BRIDGE_EXPERIMENTAL_VOICE_OVERLAY === '1',
  platform: process.platform,
  settingsFile: () => path.join(app.getPath('userData'), 'overlay-settings.json'),
  getAppOrigin,
  getMainWindow: () => mainWindow,
  preloadPath: path.join(__dirname, 'overlayPreload.js'),
  pagePath: path.join(APP_ROOT, 'static', 'overlay.html'),
});

// ─── MAIN WINDOW ──────────────────────────────────────────────
function loadAppOrigin(): void {
  const origin = getAppOrigin();
  if (!mainWindow || !origin) return;
  overlayController.clear();
  desktopCore.retire();
  appPageLoaded = false;
  void mainWindow.loadURL(origin).catch((err: unknown) => console.error('[window] load failed:', err));
}

function installSessionPolicies(): void {
  if (desktopCoreSupported) {
    const requests = session.defaultSession.webRequest;
    // The active main frame and configured origin are both required. The
    // verifier uses Electron net directly and has no renderer frame.
    requests.onSendHeaders(details => {
      const origin = getAppOrigin();
      const contents = mainWindow?.webContents;
      if (!origin || !contents || details.webContents !== contents || !details.frame ||
          details.frame !== contents.mainFrame || details.resourceType !== 'xhr' ||
          !isSameAppOrigin(details.frame.url) || !isSameAppOrigin(details.url)) return;
      desktopCore.observeTrustedRequest(origin, details);
    });
    requests.onCompleted(details => desktopCore.finishRequest(details));
    requests.onBeforeRedirect(details => desktopCore.discardRequest(details.id));
    requests.onErrorOccurred(details => desktopCore.discardRequest(details.id));
  }

  // Electron must never weaken the server-owned nonce CSP. If the server
  // unexpectedly omits CSP on a document, install a strict fail-closed fallback
  // without unsafe-inline/eval. An existing policy is preserved byte-for-byte.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders ?? {};
    const hasCsp = Object.keys(headers).some((key) => key.toLowerCase() === 'content-security-policy');
    const isDocument = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
    if (hasCsp || !isDocument || !isSameAppOrigin(details.url)) return callback({ responseHeaders: headers });
    callback({
      responseHeaders: {
        ...headers,
        'Content-Security-Policy': [
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https:; " +
          "media-src 'self' blob:; connect-src 'self' wss: https:; font-src 'self' data:; worker-src 'self' blob:; " +
          "object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
        ],
      },
    });
  });

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed: string[] = ['media', 'display-capture', 'mediaKeySystem', 'notifications'];
    const requesterUrl = (webContents as { getURL?: () => string }).getURL?.() ?? '';
    callback(isSameAppOrigin(requesterUrl) && allowed.includes(permission));
  });
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Bridge',
    backgroundColor: '#0c0e1a',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration:            false,
      contextIsolation:           true,
      sandbox:                    true,
      webSecurity:                true,
      allowRunningInsecureContent: false,
      preload: path.join(__dirname, 'preload.js'),
    },
    icon: assetPath('icon.png'),
    show: false,
  });

  overlayController.watchMainWindow(mainWindow);
  const startInBackground = Boolean(tray) && process.argv.includes(BACKGROUND_ARG);
  mainWindow.once('ready-to-show', () => { if (!startInBackground) mainWindow?.show(); });
  mainWindow.webContents.on('did-start-navigation', (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) desktopCore.retire();
  });
  mainWindow.webContents.on('render-process-gone', () => desktopCore.retire());
  mainWindow.webContents.on('did-finish-load', () => {
    appPageLoaded = isSameAppOrigin(mainWindow?.webContents.getURL() ?? '');
    if (appPageLoaded && pendingDeepLink) handleDeepLink(pendingDeepLink);
  });
  loadAppOrigin();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });

  // ══════════════════════════════════════════════════════════════════════════
  // PENCERE ICI GEZINME KILITLENIR — DERINLEMESINE SAVUNMA
  // ══════════════════════════════════════════════════════════════════════════
  // `setWindowOpenHandler` YALNIZCA YENI pencere/sekme acilislarini kapsar.
  // ANA pencerenin KENDI icinde baska bir adrese gitmesini engellemez
  // (`window.location`, `<a target="_self">`, meta refresh, JS yonlendirme).
  //
  // NEDEN ONEMLI: `setPermissionRequestHandler` bu oturuma mikrofon/kamera gibi
  // izinleri VERIR. Pencere dusman bir adrese giderse, o kaynak ZATEN VERILMIS
  // izinleri devralir. Bridge masaustu istemcisi TEK bir sunucu kaynagini yukler;
  // disari cikan her gezinme varsayilan tarayiciya devredilir.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isSameAppOrigin(url)) return;                // uygulama ici gezinme serbest
    event.preventDefault();
    openExternalSafely(url);
  });

  // Alt cerceve (iframe/webview) gezinmeleri de ayni kurala tabidir.
  mainWindow.webContents.on('will-frame-navigate', (event: Electron.Event & { url?: string }) => {
    const url = String((event as { url?: string }).url ?? '');
    if (!isSameAppOrigin(url)) event.preventDefault();
  });

  // Yeni bir webview eklenmesi ENGELLENIR.
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  mainWindow.on('close', (e: Electron.Event) => {
    if (!isQuitting && tray && process.platform !== 'darwin') {
      e.preventDefault();
      mainWindow!.hide();
      if (process.platform === 'win32' && !backgroundNoticeShown) {
        backgroundNoticeShown = true;
        tray.displayBalloon({ title: 'Bridge', content: shellText('backgroundRunning'), iconType: 'info' });
      }
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; appPageLoaded = false; desktopCore.retire(); });

  const viewItems: Electron.MenuItemConstructorOptions[] = [
    { label: shellText('reload'), accelerator: 'CmdOrCtrl+R', click: () => mainWindow!.reload() },
  ];
  // Developer tools only in development builds; an installed app exposes no dev console.
  if (!app.isPackaged) {
    viewItems.push({ label: 'DevTools', accelerator: 'F12', click: () => mainWindow!.webContents.toggleDevTools() });
  }
  viewItems.push(
    { type: 'separator' },
    { label: shellText('zoomIn'), accelerator: 'CmdOrCtrl+Plus',  click: () => { mainWindow!.webContents.zoomFactor = Math.min(mainWindow!.webContents.zoomFactor + 0.1, 3); } },
    { label: shellText('zoomOut'),  accelerator: 'CmdOrCtrl+-',     click: () => { mainWindow!.webContents.zoomFactor = Math.max(mainWindow!.webContents.zoomFactor - 0.1, 0.5); } },
    { label: shellText('resetZoom'),     accelerator: 'CmdOrCtrl+0',     click: () => { mainWindow!.webContents.zoomFactor = 1; } },
  );

  const menu = Menu.buildFromTemplate([
    {
      label: 'Bridge',
      submenu: [
        { label: shellText('about'), click: () => showAbout() },
        { type: 'separator' },
        { label: shellText('checkUpdates'), click: () => { void checkForBridgeUpdates(true); } },
        { label: shellText('installRestart'), click: () => { installDownloadedUpdate(); } },
        { label: shellText('changeServer'), click: () => openConnectWindow() },
        { type: 'separator' },
        { label: shellText('quit'), accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } },
      ],
    },
    { label: shellText('view'), submenu: viewItems },
  ]);
  Menu.setApplicationMenu(menu);
}

function showAbout(): void {
  void dialog.showMessageBox({
    type: 'info',
    title: 'Bridge',
    message: shellText('about'),
    detail: shellText('aboutDetail', { version: app.getVersion() }),
    icon: nativeImage.createFromPath(assetPath('icon.png')),
  });
}

// ─── APP LIFECYCLE ────────────────────────────────────────────
app.whenReady().then(() => {
  if (!gotLock) return;
  if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
  console.log(`🌉 ${shellText('appStarting')}`);

  installSessionPolicies();

  const { serverOrigin } = readDesktopSettings(settingsFile());
  if (serverOrigin) setAppOrigin(serverOrigin);
  initializeTray();
  if (serverOrigin) {
    createMainWindow();
  } else {
    openConnectWindow();
  }

  setupBridgeAutoUpdater(() => mainWindow);

  app.on('activate', () => {
    if (mainWindow) mainWindow.show();
    else if (getAppOrigin()) createMainWindow();
    else openConnectWindow();
  });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
let coreQuitWaiting = false;
let coreQuitDrained = false;
app.on('before-quit', (event: Electron.Event) => {
  isQuitting = true;
  if (coreQuitDrained || !desktopCore.hasWork) return;
  event.preventDefault();
  if (coreQuitWaiting) return;
  coreQuitWaiting = true;
  void desktopCore.stop().finally(() => { coreQuitDrained = true; app.quit(); });
});
app.on('quit', () => {
  teardownBridgeAutoUpdater();
  tray?.destroy();
});

/** Test hooks — module state is otherwise private to the Electron main process. */
export const _testing = {
  handleDeepLink,
  deepLinkFromArgv,
  getPendingDeepLink: (): string | null => pendingDeepLink,
  getMainWindow: (): BrowserWindow | null => mainWindow,
  getConnectWindow: (): BrowserWindow | null => connectWindow,
  isConnectPageSender,
  connectPagePath,
};
