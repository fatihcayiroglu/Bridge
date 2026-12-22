// client/js/core/lazy-panel.ts
//
// X-P8-J — load an on-demand panel only when it is first opened, instead of with the app's first download.
//
// Contract with the panel: the panel registers its own BridgeRegistry handlers in onMount (unchanged). Until then
// this helper registers stand-ins under the same names:
//   · an "open" key loads the panel's chunk, mounts it, then forwards the call (with its arguments) to the handler
//     the panel just registered;
//   · a "close" key is a no-op while the panel was never loaded (nothing is open to close).
// Concurrent first calls share one load. A failed load removes nothing: the stand-ins stay, so a later call retries.
// Only panels whose onMount does nothing but register handlers may use this (no boot-time listeners or state).

import { mount, tick, type Component } from 'svelte';
import { BridgeRegistry } from './bridge-registry.ts';

export interface LazyPanelOptions {
  rootId: string;
  load(): Promise<{ default: Component }>;
  openKeys: readonly string[];
  closeKeys?: readonly string[];
  /** Test seam. */
  mountFn?: typeof mount;
}

export interface LazyPanel {
  /** Loads and mounts now (used by tests and by callers that need the panel ready). */
  ensure(): Promise<void>;
  readonly mounted: boolean;
}

export function lazyPanel(o: LazyPanelOptions): LazyPanel {
  let loading: Promise<void> | null = null;
  let mounted = false;
  const stubs = new Map<string, (...args: unknown[]) => unknown>();

  const ensure = (): Promise<void> => {
    if (mounted) return Promise.resolve();
    loading ??= (async () => {
      const mod = await o.load();
      const host = document.getElementById(o.rootId) ?? (() => {
        const el = document.createElement('div');
        el.id = o.rootId;
        document.body.appendChild(el);
        return el;
      })();
      (o.mountFn ?? mount)(mod.default, { target: host });
      await tick();
      mounted = true;
    })().catch((error: unknown) => {
      loading = null;
      throw error;
    });
    return loading;
  };

  for (const key of o.openKeys) {
    const stub = async (...args: unknown[]): Promise<unknown> => {
      await ensure();
      const real = BridgeRegistry.get<(...a: unknown[]) => unknown>(key);
      // The panel must have replaced the stand-in in onMount; never call ourselves in a loop.
      if (!real || real === stubs.get(key)) throw new Error(`lazy panel ${o.rootId}: "${key}" was not registered on mount`);
      return real(...args);
    };
    stubs.set(key, stub);
    BridgeRegistry.register(key, stub);
  }
  for (const key of o.closeKeys ?? []) {
    const stub = (): void => { /* nothing is open before the first load */ };
    stubs.set(key, stub);
    BridgeRegistry.register(key, stub);
  }

  return { ensure, get mounted() { return mounted; } };
}
