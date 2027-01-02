// D10-05-02: SocketManager chooses WebTransport only where this browser reached the door, and learns beside WebSocket.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';

const mocks = vi.hoisted(() => {
  const registry = new Map<string, unknown>();
  return {
    registry,
    registryCall: vi.fn((name: string, ...args: unknown[]) => {
      if (name === 'getMe') return { _id: 'user-1' };
      const fn = registry.get(name);
      return typeof fn === 'function' ? Reflect.apply(fn as (...xs: unknown[]) => unknown, undefined, args) : undefined;
    }),
    registryRegister: vi.fn((name: string, value: unknown) => { registry.set(name, value); }),
    registryUnregister: vi.fn((name: string) => { registry.delete(name); }),
    registryGet: vi.fn((name: string) => registry.get(name) ?? null),
    readToken: vi.fn<() => string | null>(),
    logout: vi.fn(),
    refreshAccessToken: vi.fn<() => Promise<boolean>>(),
    wasLastRefreshFailureTransient: vi.fn<() => boolean>(() => false),
    logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn(), logDebug: vi.fn(),
  };
});

vi.mock('../js/core/bridge-registry.js', () => ({
  BridgeRegistry: {
    call: mocks.registryCall,
    register: mocks.registryRegister,
    unregister: mocks.registryUnregister,
    get: mocks.registryGet,
  },
}));
vi.mock('../js/core/auth-compat.js', () => ({ readToken: mocks.readToken, logout: mocks.logout }));
vi.mock('../js/core/api-fetch.js', () => ({
  refreshAccessToken: mocks.refreshAccessToken,
  wasLastRefreshFailureTransient: mocks.wasLastRefreshFailureTransient,
}));
vi.mock('../js/core/globals.js', () => ({ getAPI: () => 'https://bridge.example.test' }));
vi.mock('../js/core/logger.js', () => ({
  createLogger: () => ({ info: mocks.logInfo, warn: mocks.logWarn, error: mocks.logError, debug: mocks.logDebug }),
}));

import SocketManager from '../js/core/SocketManager.svelte';
import { MEMORY_KEY } from '../js/core/webtransport-choice.ts';

type Handler = (...args: unknown[]) => void;
class FakeSocket {
  connected = false;
  id: string;
  handlers = new Map<string, Handler[]>();
  onceHandlers = new Map<string, Handler[]>();
  on = vi.fn((event: string, handler: Handler) => {
    const list = this.handlers.get(event) ?? [];
    list.push(handler); this.handlers.set(event, list);
  });
  once = vi.fn((event: string, handler: Handler) => {
    const list = this.onceHandlers.get(event) ?? [];
    list.push(handler); this.onceHandlers.set(event, list);
  });
  off = vi.fn((event: string, handler: Handler) => {
    this.handlers.set(event, (this.handlers.get(event) ?? []).filter(fn => fn !== handler));
    this.onceHandlers.set(event, (this.onceHandlers.get(event) ?? []).filter(fn => fn !== handler));
  });
  removeAllListeners = vi.fn(() => { this.handlers.clear(); this.onceHandlers.clear(); });
  emit = vi.fn();
  connect = vi.fn();
  disconnect = vi.fn(() => { this.connected = false; });
  constructor(id: string) { this.id = id; }
  fire(event: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
    const once = this.onceHandlers.get(event) ?? [];
    this.onceHandlers.delete(event);
    for (const fn of once) fn(...args);
  }
}

let target: HTMLDivElement;
let instance: unknown | null = null;
let token: string | null;
let sockets: FakeSocket[];
let ioFactory: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  target = document.createElement('div'); document.body.appendChild(target);
  mocks.registry.clear();
  for (const fn of [mocks.registryCall, mocks.registryRegister, mocks.registryUnregister, mocks.registryGet,
    mocks.readToken, mocks.logout, mocks.refreshAccessToken, mocks.logInfo, mocks.logWarn, mocks.logError, mocks.logDebug]) fn.mockClear();
  token = 'token-1';
  mocks.readToken.mockImplementation(() => token);
  mocks.refreshAccessToken.mockImplementation(async () => { token = 'token-2'; return true; });
  sockets = [];
  ioFactory = vi.fn(() => {
    const socket = new FakeSocket(`sock-${sockets.length + 1}`);
    sockets.push(socket);
    return socket;
  });
  vi.stubGlobal('io', ioFactory);
});

afterEach(async () => {
  if (instance) { await unmount(instance as never); instance = null; }
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

class FakeTransport {
  static opened: string[] = [];
  ready: Promise<void>;
  closed = false;
  constructor(url: string) { FakeTransport.opened.push(url); this.ready = Promise.resolve(); }
  close() { this.closed = true; }
}

function withEngine(socket: FakeSocket, name: string): void {
  (socket as unknown as { io: unknown }).io = { engine: { transport: { name } } };
}

describe('SocketManager and WebTransport', () => {
  beforeEach(() => {
    localStorage.clear();
    FakeTransport.opened = [];
  });

  it('connects over WebSocket, asks once what the server offers, and probes the door beside it', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ protocolVersion: 1, transports: ['websocket', 'webtransport'] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebTransport', FakeTransport);
    instance = mount(SocketManager, { target });
    expect(ioFactory).toHaveBeenCalledWith('https://bridge.example.test', { auth: { token: 'token-1' }, transports: ['websocket', 'polling'] });
    const first = sockets[0];
    withEngine(first, 'websocket');
    first.connected = true; first.fire('connect');
    await vi.waitFor(() => expect(FakeTransport.opened).toEqual(['https://bridge.example.test/socket.io/?EIO=4&transport=webtransport']));
    first.fire('connect');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://bridge.example.test/api/transport', expect.objectContaining({ credentials: 'omit' }));
    await vi.waitFor(() => expect(localStorage.getItem(MEMORY_KEY)).toContain('reached'));
  });

  it('opens over WebTransport first once the door answered, and notes a fallback as a failure', async () => {
    localStorage.setItem(MEMORY_KEY, JSON.stringify({ 'https://bridge.example.test': { reached: Date.now() - 1000 } }));
    vi.stubGlobal('WebTransport', FakeTransport);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    instance = mount(SocketManager, { target });
    expect(ioFactory).toHaveBeenCalledWith('https://bridge.example.test', {
      auth: { token: 'token-1' }, transports: ['webtransport', 'websocket', 'polling'], tryAllTransports: true,
    });
    const first = sockets[0];
    withEngine(first, 'websocket');
    first.connected = true; first.fire('connect');
    const kept = JSON.parse(localStorage.getItem(MEMORY_KEY)!)['https://bridge.example.test'];
    expect(kept.failed).toBeGreaterThanOrEqual(kept.reached);
    // The door is asked again only the next day, and once a page.
    await vi.advanceTimersByTimeAsync(10);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(FakeTransport.opened).toEqual([]);
  });

  it('asks nothing more when WebTransport carries the connection', async () => {
    localStorage.setItem(MEMORY_KEY, JSON.stringify({ 'https://bridge.example.test': { reached: Date.now() - 1000 } }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebTransport', FakeTransport);
    instance = mount(SocketManager, { target });
    const first = sockets[0];
    withEngine(first, 'webtransport');
    first.connected = true; first.fire('connect');
    expect(fetchMock).not.toHaveBeenCalled();
    const kept = JSON.parse(localStorage.getItem(MEMORY_KEY)!)['https://bridge.example.test'];
    expect(kept.failed).toBeUndefined();
  });

  it('stays on WebSocket in a browser without WebTransport', () => {
    localStorage.setItem(MEMORY_KEY, JSON.stringify({ 'https://bridge.example.test': { reached: Date.now() - 1000 } }));
    vi.stubGlobal('WebTransport', undefined);
    instance = mount(SocketManager, { target });
    expect(ioFactory).toHaveBeenCalledWith('https://bridge.example.test', { auth: { token: 'token-1' }, transports: ['websocket', 'polling'] });
  });
});
