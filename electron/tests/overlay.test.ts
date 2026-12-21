import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { BrowserWindow, ipcMain, session } from 'electron';
import { createOverlayController, OVERLAY_PARTITION } from '../overlay';
import { readOverlayOptInOrigin, sanitizeOverlayModel, writeOverlayOptInOrigin } from '../overlayModel';
import { setAppOrigin } from '../navigationPolicy';

const origin = 'https://bridge.test';
const model = { participants: [{ name: 'Alice', muted: false, speaking: true, self: false }] };
const pagePath = path.resolve(__dirname, '../static/overlay.html');
const mockIpc = ipcMain as typeof ipcMain & {
  _invoke(channel: string, event: unknown): Promise<unknown>;
  _trigger(channel: string, event: unknown, payload?: unknown): void;
};

let directory: string;
let settingsFile: string;
let main: BrowserWindow;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-overlay-test-'));
  settingsFile = path.join(directory, 'overlay-settings.json');
  setAppOrigin(origin);
  main = new BrowserWindow();
  await main.loadURL(origin);
});

afterEach(() => {
  setAppOrigin(null);
  for (const file of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, file));
  fs.rmdirSync(directory);
});

function setup(overrides: { experimental?: boolean; platform?: string } = {}) {
  let appOrigin = origin;
  const overlay = createOverlayController({
    experimental: true,
    platform: 'win32',
    settingsFile: () => settingsFile,
    getAppOrigin: () => appOrigin,
    getMainWindow: () => main,
    pagePath,
    preloadPath: path.resolve(__dirname, '../overlayPreload.js'),
    ...overrides,
  });
  overlay.watchMainWindow(main);
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  return {
    overlay,
    event,
    update: (payload: unknown = model) => mockIpc._trigger('overlay:update', event, payload),
    getState: () => mockIpc._invoke('overlay:get-state', event),
    connect(origin: string): void { appOrigin = origin; setAppOrigin(origin); },
  };
}

function emit(target: BrowserWindow | BrowserWindow['webContents'], event: string, ...args: unknown[]) {
  (target as typeof target & { emit(name: string, ...values: unknown[]): void }).emit(event, ...args);
}

test('bounds roster data, drops identifiers and strips controls without cutting emoji', () => {
  const roster = sanitizeOverlayModel({ participants: [null, {
    name: '\u202eAlice\u2028', speaking: true, muted: true, self: 1, token: 'secret', userId: 'alice',
  }, ...Array.from({ length: 29 }, () => ({ name: '🟢'.repeat(35), self: true }))] });
  expect(roster?.participants).toHaveLength(25);
  expect(roster?.participants[0]).toEqual({ name: 'Alice', speaking: false, muted: true, self: false });
  expect(roster?.participants[1]).toEqual({ name: '🟢'.repeat(32), speaking: false, muted: false, self: true });
  expect(sanitizeOverlayModel({ participants: [{ name: '\u0007' }] })?.participants[0]?.name).toBe('?');
  expect(sanitizeOverlayModel({ participants: Array.from({ length: 501 }, () => ({})) })).toBeNull();
  expect(sanitizeOverlayModel(null)).toBeNull();
});

test('missing and malformed consent files fail closed and the setting roundtrips', () => {
  expect(readOverlayOptInOrigin(settingsFile)).toBeNull();
  fs.writeFileSync(settingsFile, '{ malformed');
  expect(readOverlayOptInOrigin(settingsFile)).toBeNull();
  writeOverlayOptInOrigin(settingsFile, origin);
  expect(readOverlayOptInOrigin(settingsFile)).toBe(origin);
  writeOverlayOptInOrigin(settingsFile, null);
  expect(readOverlayOptInOrigin(settingsFile)).toBeNull();
});

test.each([{ experimental: false }, { platform: 'linux' }])('keeps the candidate unavailable with %p', async (options) => {
  writeOverlayOptInOrigin(settingsFile, origin);
  const { overlay, getState, update } = setup(options);
  expect(overlay.setEnabled(true)).toEqual({ supported: false, enabled: false });
  await expect(getState()).resolves.toEqual({ supported: false, enabled: false });
  update();
  expect(session.fromPartition).not.toHaveBeenCalled();
});

test('manual consent is origin-bound and gives the renderer no enable handler', async () => {
  const { overlay, getState, event, update, connect } = setup();
  await expect(getState()).resolves.toEqual({ supported: true, enabled: false });
  await expect(mockIpc._invoke('overlay:set-enabled', event)).rejects.toThrow('No handler');
  update();
  expect(session.fromPartition).not.toHaveBeenCalled();
  expect(overlay.setEnabled(true)).toEqual({ supported: true, enabled: true });
  expect(main.webContents.send).toHaveBeenCalledWith('overlay:state', { supported: true, enabled: true });
  expect(readOverlayOptInOrigin(settingsFile)).toBe(origin);
  expect(session.fromPartition).not.toHaveBeenCalled();
  connect('https://next.bridge.test');
  await main.loadURL('https://next.bridge.test');
  await expect(getState()).resolves.toEqual({ supported: true, enabled: false });
  update();
  expect(session.fromPartition).not.toHaveBeenCalled();
});

test('accepts only the configured top frame of the exact Bridge window', async () => {
  const { overlay, event } = setup();
  overlay.setEnabled(true);
  for (const wrongEvent of [
    { sender: event.sender, senderFrame: { url: origin } },
    { sender: new BrowserWindow().webContents, senderFrame: event.senderFrame },
    { sender: event.sender, senderFrame: null },
  ]) {
    await expect(mockIpc._invoke('overlay:get-state', wrongEvent)).rejects.toThrow('Untrusted IPC sender');
    mockIpc._trigger('overlay:update', wrongEvent, model);
  }
  await main.loadURL('https://other.bridge.test');
  await expect(mockIpc._invoke('overlay:get-state', event)).rejects.toThrow('Untrusted IPC sender');
  mockIpc._trigger('overlay:update', event, model);
  expect(session.fromPartition).not.toHaveBeenCalled();
});

test('opens a noninteractive isolated overlay, restricts loads to its own assets, and destroys on leave', () => {
  const { overlay, update } = setup();
  overlay.setEnabled(true);
  update();
  expect(session.fromPartition).toHaveBeenCalledWith(OVERLAY_PARTITION);
  const partition = jest.mocked(session.fromPartition).mock.results[0]?.value;
  const [allowRequest] = jest.mocked(partition.webRequest.onBeforeRequest).mock.calls[0]!;
  const decide = jest.fn();
  for (const file of ['overlay.html', 'overlay.css', 'overlay.js']) {
    allowRequest({ url: pathToFileURL(path.join(path.dirname(pagePath), file)).href }, decide);
    expect(decide).toHaveBeenLastCalledWith({ cancel: false });
  }
  for (const url of ['https://bridge.test/', pathToFileURL(settingsFile).href]) {
    allowRequest({ url }, decide);
    expect(decide).toHaveBeenLastCalledWith({ cancel: true });
  }
  expect(partition.setPermissionCheckHandler).toHaveBeenCalledWith(expect.any(Function));
  expect(jest.mocked(partition.setPermissionCheckHandler).mock.calls[0]?.[0]()).toBe(false);

  const window = BrowserWindow.getAllWindows().slice(-1)[0]!;
  expect(window).not.toBe(main);
  expect(window.loadFile).toHaveBeenCalledWith(pagePath);
  expect(window.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
  expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver');
  expect(window.show).not.toHaveBeenCalled();
  expect(window.showInactive).not.toHaveBeenCalled();
  emit(window.webContents, 'did-finish-load');
  expect(window.webContents.send).toHaveBeenCalledWith('overlay:model', model);
  expect(window.showInactive).toHaveBeenCalledTimes(1);
  update();
  expect(window.webContents.send).toHaveBeenCalledTimes(1);
  update({ participants: [] });
  expect(window.destroy).toHaveBeenCalledTimes(1);
});

test.each(['did-navigate', 'render-process-gone'])('clears the pending and visible roster on %s', (event) => {
  const { overlay, update } = setup();
  overlay.setEnabled(true);
  update();
  const window = BrowserWindow.getAllWindows().slice(-1)[0]!;
  emit(main.webContents, event);
  expect(window.destroy).toHaveBeenCalledTimes(1);
  emit(window.webContents, 'did-finish-load');
  expect(window.showInactive).not.toHaveBeenCalled();
  expect(window.webContents.send).not.toHaveBeenCalled();
});

test('disabling destroys the roster immediately and future updates cannot reopen it', () => {
  const { overlay, update } = setup();
  overlay.setEnabled(true);
  update();
  const window = BrowserWindow.getAllWindows().slice(-1)[0]!;
  expect(overlay.setEnabled(false)).toEqual({ supported: true, enabled: false });
  expect(window.destroy).toHaveBeenCalledTimes(1);
  update();
  expect(BrowserWindow.getAllWindows().slice(-1)[0]).toBe(window);
  expect(readOverlayOptInOrigin(settingsFile)).toBeNull();
});
