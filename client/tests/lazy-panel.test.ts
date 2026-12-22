// X-P8-J — lazy panels: loaded on first open, calls forwarded, close is a no-op before load, failures retry.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { lazyPanel } from '../js/core/lazy-panel.ts';

const KEYS = ['openLazyTest', 'openLazyOther', 'closeLazyTest'];
afterEach(() => { for (const k of KEYS) BridgeRegistry.unregister(k); document.body.innerHTML = ''; });

/** A fake panel module: mounting registers the real handlers, like a panel's onMount does. */
function fakePanel(calls: unknown[][], registers = true) {
  const mountFn = vi.fn(() => {
    if (registers) {
      BridgeRegistry.register('openLazyTest', (...a: unknown[]) => { calls.push(['open', ...a]); return 'opened'; });
      BridgeRegistry.register('openLazyOther', (...a: unknown[]) => { calls.push(['other', ...a]); });
      BridgeRegistry.register('closeLazyTest', () => { calls.push(['close']); });
    }
    return {};
  });
  const load = vi.fn(async () => ({ default: (() => null) as never }));
  return { mountFn: mountFn as never, load, rawMount: mountFn };
}

describe('lazyPanel', () => {
  it('registers stand-ins at once, loads nothing until the first open, then forwards the call with its arguments', async () => {
    const calls: unknown[][] = [];
    const { mountFn, load, rawMount } = fakePanel(calls);
    const panel = lazyPanel({ rootId: 'lazy-root', load, openKeys: ['openLazyTest', 'openLazyOther'], closeKeys: ['closeLazyTest'], mountFn });
    expect(BridgeRegistry.has('openLazyTest')).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(panel.mounted).toBe(false);

    await expect(BridgeRegistry.call<Promise<unknown>>('openLazyTest', 'a', 2)).resolves.toBe('opened');
    expect(calls).toEqual([['open', 'a', 2]]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(rawMount).toHaveBeenCalledTimes(1);
    expect(document.getElementById('lazy-root')).not.toBeNull();
    expect(panel.mounted).toBe(true);

    // After mounting, the panel's own handlers are in place: no second load.
    BridgeRegistry.call('openLazyOther', 'x');
    BridgeRegistry.call('closeLazyTest');
    expect(calls).toEqual([['open', 'a', 2], ['other', 'x'], ['close']]);
    await panel.ensure();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('close before any open does nothing and loads nothing', () => {
    const { mountFn, load } = fakePanel([]);
    lazyPanel({ rootId: 'lazy-root', load, openKeys: ['openLazyTest'], closeKeys: ['closeLazyTest'], mountFn });
    expect(BridgeRegistry.call('closeLazyTest')).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });

  it('concurrent first opens share one load; an existing root element is reused', async () => {
    const root = document.createElement('div'); root.id = 'lazy-root'; document.body.append(root);
    const calls: unknown[][] = [];
    const { mountFn, load, rawMount } = fakePanel(calls);
    lazyPanel({ rootId: 'lazy-root', load, openKeys: ['openLazyTest', 'openLazyOther'], mountFn });
    await Promise.all([BridgeRegistry.call('openLazyTest', 1), BridgeRegistry.call('openLazyOther', 2)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(rawMount).toHaveBeenCalledTimes(1);
    expect((rawMount.mock.calls[0] as unknown as [unknown, { target: HTMLElement }])[1].target).toBe(root);
    expect(calls).toEqual(expect.arrayContaining([['open', 1], ['other', 2]]));
  });

  it('a failed load keeps the stand-ins so a later open retries', async () => {
    const calls: unknown[][] = [];
    const { mountFn, rawMount } = fakePanel(calls);
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ default: (() => null) as never });
    lazyPanel({ rootId: 'lazy-root', load, openKeys: ['openLazyTest'], mountFn });
    await expect(BridgeRegistry.call<Promise<unknown>>('openLazyTest')).rejects.toThrow('offline');
    expect(rawMount).not.toHaveBeenCalled();
    await expect(BridgeRegistry.call<Promise<unknown>>('openLazyTest')).resolves.toBe('opened');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a panel that does not register its handler is reported, never called in a loop', async () => {
    const { mountFn, load } = fakePanel([], false);
    lazyPanel({ rootId: 'lazy-root', load, openKeys: ['openLazyTest'], mountFn });
    await expect(BridgeRegistry.call<Promise<unknown>>('openLazyTest')).rejects.toThrow(/was not registered on mount/);
  });
});

describe('production lazy panels', () => {
  it('events and polls register their open/close names at import without loading the panel', async () => {
    for (const k of ['openServerEvents', 'closeServerEvents', 'openPolls', 'closePolls']) BridgeRegistry.unregister(k);
    const events = await import('../js/core/server-events-svelte.ts');
    const polls = await import('../js/core/polls-svelte.ts');
    for (const k of ['openServerEvents', 'closeServerEvents', 'openPolls', 'closePolls']) expect(BridgeRegistry.has(k)).toBe(true);
    expect(events.serverEventsPanel.mounted).toBe(false);
    expect(polls.pollsPanel.mounted).toBe(false);
  });
});
