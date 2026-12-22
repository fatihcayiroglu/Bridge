'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const out = process.env.BENCH_OUT;
const web = process.env.BENCH_WEB_DIR;
app.setPath('userData', process.env.BENCH_PROFILE);
app.commandLine.appendSwitch('disable-background-timer-throttling');

app.whenReady().then(() => {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    useContentSize: true,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.removeMenu();
  ipcMain.handle('bench:write', (event, line) => {
    if (event.sender !== window.webContents || typeof line !== 'string') return;
    fs.appendFileSync(out, `${line}\n`);
    if (line.startsWith('done ')) app.quit();
  });
  ipcMain.handle('bench:config', (event) => (event.sender === window.webContents
    ? { scrollS: Number(process.env.BENCH_SCROLL_S) || 10, streamS: Number(process.env.BENCH_STREAM_S) || 10, cap: Number(process.env.BENCH_CAP) || 0 }
    : null));
  window.loadFile(path.join(web, process.env.BENCH_MODE === 'chat' ? 'chat.html' : 'index.html'));
  // Chromium's own view of acceleration (gpu_compositing 'enabled' means hardware compositing).
  setTimeout(() => {
    const status = app.getGPUFeatureStatus();
    fs.appendFileSync(out, `gpu_compositing ${status.gpu_compositing} rasterization ${status.rasterization} webgl ${status.webgl}\n`);
  }, 1000);
});
app.on('window-all-closed', () => app.quit());
