// Encrypted conversations in this browser as a whole (client/js/core/e2ee/runtime.ts): whether they can be had, the
// key from the passkey, the device the worker opens, and the courier that panels follow. The world under it keeps the
// server's and the module's rules (tests/helpers/e2ee-world.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Courier } from '../js/core/e2ee/courier.ts';
import { SealedRuntime, browserDeps, sealedRuntime, setSealedRuntime, type Phase, type RuntimeDeps } from '../js/core/e2ee/runtime.ts';
import type { DeviceKey } from '../js/core/e2ee/passkey-key.ts';
import { DeliveryService, FakeDevice } from './helpers/e2ee-world.ts';

const DM = 'ada_bora';

function browser(server: DeliveryService, user: string | null, key: DeviceKey = { ok: true, key: 'k'.repeat(44), credential: 'c' }) {
  const device = new FakeDevice(user ?? 'nobody');
  const terminate = vi.fn();
  const opened: string[] = [];
  let failOpen = false;
  const deps: RuntimeDeps = {
    available: vi.fn(async () => true),
    deviceKey: vi.fn(async () => key),
    client: async () => ({
      ask: (command) => device.ask(command),
      open: async (who, secret) => {
        if (failOpen) throw new Error('the worker stopped');
        opened.push(`${who}:${secret}`);
        return { device: device.id, code: '12345 67890' };
      },
      terminate,
    }),
    post: async (id) => server.as(device.id.user, id),
    user: () => user,
  };
  return { deps, device, terminate, opened, failOpen: () => { failOpen = true; } };
}

/** Bora, on another device, begins the conversation so that Ada's browser has something to join. */
async function bora(server: DeliveryService) {
  const device = new FakeDevice('bora');
  const courier = new Courier(device, server.as('bora', device.id.device), device.id, {
    lines() {}, standing() {}, trouble() {}, failed() {}, plain() {},
  });
  await courier.register();
  courier.know(DM, true);
  return { device, courier };
}

const phases = (runtime: SealedRuntime) => {
  const seen: Phase[] = [];
  runtime.onPhase((phase) => seen.push(phase));
  return seen;
};

afterEach(() => {
  setSealedRuntime(null);
  vi.unstubAllGlobals();
});

describe('encrypted conversations in this browser', () => {
  it('open from the passkey, register the device and carry a conversation both ways', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const ada = browser(server, 'ada');
    const runtime = new SealedRuntime(ada.deps);
    const seen = phases(runtime);
    const lines: string[] = [];
    const standings: string[] = [];
    const stop = runtime.watch(DM, true, {
      lines: (fresh) => lines.push(...fresh.filter((l) => l.entry.state === 'said').map((l) => String(l.entry.text))),
      standing: (standing) => standings.push(standing),
    });

    expect((await runtime.unlock()).phase).toBe('open');
    expect(seen.map((p) => p.phase)).toEqual(['locked', 'opening', 'open']);
    expect(ada.opened).toEqual([`ada:${'k'.repeat(44)}`]);
    expect(runtime.phase).toMatchObject({ phase: 'open', code: '12345 67890', device: ada.device.id });
    // Registered: the other side finds this browser's packages.
    expect(server.devices.has(ada.device.id.device)).toBe(true);

    const other = await bora(server);
    await other.courier.begin(DM);
    runtime.arrived(DM);
    await vi.waitFor(() => expect(standings.at(-1)).toBe('active'));

    await other.courier.send(DM, 'hello from bora', 'b1');
    runtime.arrived(DM);
    await vi.waitFor(() => expect(lines).toContain('hello from bora'));

    await runtime.courier!.send(DM, 'and back', 'a1');
    await other.courier.settle(DM);
    expect((await other.courier.page(DM, null)).map((l) => l.entry.text)).toContain('and back');

    stop();
    // Nobody follows it any more, so news about it is not fetched here.
    const settle = vi.spyOn(runtime.courier!, 'settle');
    runtime.arrived(DM);
    expect(settle).not.toHaveBeenCalled();
  });

  it('knows a conversation opened after the device as well as one opened before it', async () => {
    const server = new DeliveryService();
    server.room('g1', ['ada', 'bora']);
    const ada = browser(server, 'ada');
    const runtime = new SealedRuntime(ada.deps);
    await runtime.unlock();
    const know = vi.spyOn(runtime.courier!, 'know');
    const settle = vi.spyOn(runtime.courier!, 'settle');
    const stop = runtime.watch('g1', false, {});
    expect(know).toHaveBeenCalledWith('g1', false);
    expect(settle).toHaveBeenCalledWith('g1', 'quiet');
    // Two panels can follow one conversation; it is forgotten when the last one goes.
    const second = runtime.watch('g1', false, {});
    stop();
    runtime.arrived('g1');
    expect(settle).toHaveBeenCalledWith('g1', 'news');
    second();
  });

  it('asks the passkey only once at a time and not again while open', async () => {
    const server = new DeliveryService();
    const ada = browser(server, 'ada');
    const runtime = new SealedRuntime(ada.deps);
    const [first, second] = await Promise.all([runtime.unlock(), runtime.unlock()]);
    expect(first.phase).toBe('open');
    expect(second.phase).toBe('open');
    await runtime.unlock();
    expect(ada.deps.deviceKey).toHaveBeenCalledTimes(1);
  });

  it('says why the passkey gave no key, and stays closed', async () => {
    for (const reason of ['no-prf', 'cancelled', 'failed'] as const) {
      const runtime = new SealedRuntime(browser(new DeliveryService(), 'ada', { ok: false, reason }).deps);
      expect(await runtime.unlock()).toEqual({ phase: 'locked', trouble: reason });
      expect(runtime.courier).toBeNull();
    }
    const unsupported = new SealedRuntime(browser(new DeliveryService(), 'ada', { ok: false, reason: 'unsupported' }).deps);
    expect(await unsupported.unlock()).toEqual({ phase: 'unavailable', reason: 'unsupported' });
  });

  it('closes the worker again when the device does not open', async () => {
    const ada = browser(new DeliveryService(), 'ada');
    ada.failOpen();
    const runtime = new SealedRuntime(ada.deps);
    expect(await runtime.unlock()).toEqual({ phase: 'locked', trouble: 'failed' });
    expect(ada.terminate).toHaveBeenCalledTimes(1);
    expect(runtime.courier).toBeNull();
  });

  it('opens nothing for nobody, and nothing where the server has no module', async () => {
    const nobody = browser(new DeliveryService(), null);
    const runtime = new SealedRuntime(nobody.deps);
    expect(await runtime.unlock()).toEqual({ phase: 'locked', trouble: null });
    expect(nobody.deps.deviceKey).not.toHaveBeenCalled();

    const without = browser(new DeliveryService(), 'ada');
    vi.mocked(without.deps.available).mockResolvedValue(false);
    const bare = new SealedRuntime(without.deps);
    expect(await bare.unlock()).toEqual({ phase: 'unavailable', reason: 'no-module' });
    expect(await bare.check()).toEqual({ phase: 'unavailable', reason: 'no-module' });
    // The server is asked once.
    expect(without.deps.available).toHaveBeenCalledTimes(1);
    bare.lock();
    expect(bare.phase.phase).toBe('unavailable');
  });

  it('closes the device on sign-out and passes troubles on', async () => {
    const server = new DeliveryService();
    const ada = browser(server, 'ada');
    const runtime = new SealedRuntime(ada.deps);
    const troubles: string[] = [];
    const quiet = runtime.onTrouble((kind) => troubles.push(kind));
    await runtime.unlock();
    // Nothing encrypted is here yet to let another device into.
    await runtime.courier!.admit('99999 9');
    expect(troubles).toEqual(['nothing-to-share']);
    quiet();
    runtime.trouble('store');
    expect(troubles).toEqual(['nothing-to-share']);

    runtime.lock();
    expect(ada.terminate).toHaveBeenCalledTimes(1);
    expect(runtime.courier).toBeNull();
    expect(runtime.phase).toEqual({ phase: 'locked', trouble: null });
  });

  it('passes a failed send and a plain line to the panels that follow the conversation', () => {
    const runtime = new SealedRuntime(browser(new DeliveryService(), 'ada').deps);
    const failed = vi.fn();
    const plain = vi.fn();
    runtime.watch(DM, true, { failed, plain });
    runtime.watch('other', true, {});
    runtime.failed(DM, 'n1', 'NOT_OPEN');
    runtime.plain(DM, 'hi', 'n2');
    runtime.lines('other', [], 'news');
    runtime.standing('other', 'plain');
    expect(failed).toHaveBeenCalledWith('n1', 'NOT_OPEN');
    expect(plain).toHaveBeenCalledWith('hi', 'n2');
  });
});

describe('the page\'s one runtime', () => {
  it('is made once and closes on sign-out', () => {
    const runtime = sealedRuntime();
    expect(sealedRuntime()).toBe(runtime);
    const lock = vi.spyOn(runtime, 'lock');
    document.dispatchEvent(new Event('bridge:auth-logout'));
    expect(lock).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new CustomEvent('bridge:local-account-erasing', { detail: { userId: 'ada' } }));
    expect(lock).toHaveBeenCalledTimes(2);
  });
});

describe('what this browser offers', () => {
  it('has encrypted conversations only with a worker, WebAssembly, IndexedDB and the module', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('indexedDB', {});
    expect(await browserDeps().available()).toBe(true);
    expect(fetch).toHaveBeenCalledWith('/js/bridge-e2ee.wasm', { method: 'HEAD', credentials: 'same-origin', cache: 'no-cache' });

    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await browserDeps().available()).toBe(false);
    fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await browserDeps().available()).toBe(false);

    vi.stubGlobal('Worker', undefined);
    expect(await browserDeps().available()).toBe(false);
  });

  it('takes the person from the signed-in user and posts as the device', async () => {
    vi.stubGlobal('currentUser', { id: 'ada' });
    expect(browserDeps().user()).toBe('ada');
    vi.stubGlobal('currentUser', { _id: 'bora' });
    expect(browserDeps().user()).toBe('bora');
    vi.stubGlobal('currentUser', null);
    expect(browserDeps().user()).toBeNull();
    expect(typeof (await browserDeps().post('d'.repeat(32))).register).toBe('function');
  });

  it('starts its worker and asks the passkey only when the device opens', async () => {
    const made: string[] = [];
    vi.stubGlobal('Worker', class { onmessage = null; onerror = null; constructor(url: string) { made.push(url); } postMessage() {} terminate() {} });
    const client = await browserDeps().client();
    expect(made).toEqual(['/js/e2ee-worker.js']);
    client.terminate();
    vi.stubGlobal('navigator', { credentials: undefined });
    expect(await browserDeps().deviceKey('ada')).toEqual({ ok: false, reason: 'unsupported' });
  });
});
