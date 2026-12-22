'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('benchHost', { write: (line) => ipcRenderer.invoke('bench:write', line), config: () => ipcRenderer.invoke('bench:config') });
