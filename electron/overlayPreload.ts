// electron/overlayPreload.ts
//
// P8-05 — the whole bridge of the overlay page: it can only RECEIVE the roster.
// It exposes no way to send anything to the main process.

import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';

contextBridge.exposeInMainWorld('overlayView', {
  onModel: (cb: (model: unknown) => void): void => {
    ipcRenderer.on('overlay:model', (_: IpcRendererEvent, model: unknown) => cb(model));
  },
});
