declare namespace Electron {
  interface Event { preventDefault(): void; }
  interface NativeImage { resize(opts: { width?: number; height?: number }): NativeImage; isEmpty(): boolean; }
  interface MenuItem { checked?: boolean; }
  interface MenuItemConstructorOptions {
    label?: string;
    type?: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio';
    checked?: boolean;
    accelerator?: string;
    click?: (item: MenuItem) => void;
    submenu?: MenuItemConstructorOptions[];
  }
  interface IpcMainEvent { sender?: { getURL?(): string } | null; senderFrame?: { url?: string | null } | null }
  interface IpcMainInvokeEvent { sender?: { getURL?(): string } | null; senderFrame?: { url?: string | null } | null }
  interface IpcRendererEvent {}
  interface NetworkRequest {
    id: number;
    url: string;
    method: string;
    resourceType: string;
    webContents?: unknown;
    frame?: { url: string } | null;
  }
}

declare namespace NodeJS { interface Process { defaultApp?: boolean; resourcesPath: string; } }

declare module 'electron' {
  export const app: {
    setAsDefaultProtocolClient(scheme: string, path?: string, args?: string[]): boolean;
    requestSingleInstanceLock(): boolean;
    quit(): void;
    on(event: string, listener: (...args: any[]) => void): void;
    whenReady(): Promise<void>;
    dock?: { hide(): void };
    isQuitting?: boolean;
    isPackaged: boolean;
    getVersion(): string;
    getLocale(): string;
    getPath(name: 'userData'): string;
    getAppPath(): string;
    getLoginItemSettings(options: { args: string[] }): { openAtLogin: boolean };
    setLoginItemSettings(options: { openAtLogin: boolean; args: string[] }): void;
    setAppUserModelId(id: string): void;
  };
  export class BrowserWindow {
    static getAllWindows(): BrowserWindow[];
    constructor(opts?: Record<string, unknown>);
    webContents: {
      mainFrame: { url: string };
      getURL(): string;
      executeJavaScript(script: string): Promise<unknown>;
      send(channel: string, ...args: unknown[]): void;
      setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
      /**
       * Bu saplama `on` ILAN ETMIYORDU. `main.ts` ise Electron guvenlik
       * kontrol listesinin UC maddesini tam olarak bununla kuruyor:
       * `will-navigate`, `will-frame-navigate` ve `will-attach-webview`.
       * Sonuc: electron typecheck'i 7 hatayla kirmiziydi ve bu GUVENLIK
       * kancalarinin tipleri hic dogrulanmiyordu.
       */
      on(event: string, listener: (...args: any[]) => void): void;
      once(event: string, listener: (...args: any[]) => void): void;
      toggleDevTools(): void;
      zoomFactor: number;
      isDestroyed(): boolean;
    };
    loadURL(url: string): Promise<void>;
    once(event: string, listener: (...args: any[]) => void): void;
    on(event: string, listener: (...args: any[]) => void): void;
    show(): void;
    hide(): void;
    focus(): void;
    restore(): void;
    reload(): void;
    // P8-05 overlay window.
    loadFile(path: string): Promise<void>;
    setMenu(menu: unknown): void;
    setIgnoreMouseEvents(ignore: boolean): void;
    setAlwaysOnTop(flag: boolean, level?: 'screen-saver'): void;
    showInactive(): void;
    destroy(): void;
    close(): void;
    isDestroyed(): boolean;
    isMinimized(): boolean;
    isVisible(): boolean;
  }
  // Gercek Electron API'si Promise dondurur; birlesim `void` icerdigi icin
  // `.catch(...)` cagrilamiyordu (main.ts: harici acilma hatasi yutulur).
  export const shell: { openExternal(url: string): Promise<void> };
  export const Menu: { buildFromTemplate(tpl: Electron.MenuItemConstructorOptions[]): unknown; setApplicationMenu(menu: unknown): void };
  export const dialog: { showMessageBox(opts: { type: 'info'; title: string; message: string; detail: string; icon?: Electron.NativeImage }): Promise<unknown> };
  export const net: { fetch(url: string, options: RequestInit): Promise<Response> };
  export class Tray {
    constructor(image: Electron.NativeImage);
    setToolTip(text: string): void;
    setContextMenu(menu: unknown): void;
    on(event: string, listener: (...args: any[]) => void): void;
    displayBalloon(opts: { title: string; content: string; iconType?: 'info' }): void;
    destroy(): void;
  }
  export class Notification {
    constructor(opts: { title: string; body: string; icon?: string | Electron.NativeImage; silent?: boolean });
    static isSupported(): boolean;
    on(event: string, listener: (...args: any[]) => void): void;
    show(): void;
  }
  export const nativeImage: { createFromPath(path: string): Electron.NativeImage; createEmpty(): Electron.NativeImage };
  export const session: {
    fromPartition(partition: string): {
      setPermissionRequestHandler(handler: (webContents: unknown, permission: string, callback: (allowed: boolean) => void) => void): void;
      setPermissionCheckHandler(handler: () => boolean): void;
      webRequest: { onBeforeRequest(handler: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void): void };
    };
    defaultSession: {
      webRequest: {
        onHeadersReceived(handler: (details: { url: string; resourceType: string; responseHeaders?: Record<string, string[]> }, callback: (response: { responseHeaders?: Record<string, string[]> }) => void) => void): void;
        onSendHeaders(handler: (details: Electron.NetworkRequest & { requestHeaders: Record<string, string> }) => void): void;
        onCompleted(handler: (details: Electron.NetworkRequest & { statusCode: number; fromCache: boolean }) => void): void;
        onBeforeRedirect(handler: (details: Electron.NetworkRequest) => void): void;
        onErrorOccurred(handler: (details: Electron.NetworkRequest) => void): void;
      };
      setPermissionRequestHandler(handler: (webContents: unknown, permission: string, callback: (allowed: boolean) => void) => void): void;
    };
  };
  export const ipcMain: { on(channel: string, handler: (...args: any[]) => void): void; handle(channel: string, handler: (...args: any[]) => unknown): void };
  export const contextBridge: { exposeInMainWorld(key: string, api: unknown): void };
  export const ipcRenderer: { send(channel: string, ...args: unknown[]): void; invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>; on(channel: string, listener: (...args: any[]) => void): void; removeListener(channel: string, listener: (...args: any[]) => void): void };
  export type IpcRendererEvent = Electron.IpcRendererEvent;
  export type IpcMainEvent = Electron.IpcMainEvent;
  export type IpcMainInvokeEvent = Electron.IpcMainInvokeEvent;
}

declare module 'electron-updater' {
  export const autoUpdater: {
    checkForUpdates(): Promise<unknown>;
    checkForUpdatesAndNotify(): Promise<unknown>;
    downloadUpdate(): Promise<unknown>;
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
    logger: unknown;
    autoDownload: boolean;
    autoInstallOnAppQuit: boolean;
    allowPrerelease: boolean;
    on(event: string, listener: (...args: any[]) => void): void;
  };
}
