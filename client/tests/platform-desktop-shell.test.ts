// P8: desktop shell port over the existing Electron preload API.
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
import { describe, expect, it, vi } from 'vitest';
import { electronDesktopShell, type DesktopGlobals } from '../staging/bridge-core/platform/desktop-shell.ts';

function bridge() {
  const off = vi.fn();
  return {
    off,
    electronBridge: {
      onDeepLink: vi.fn(() => off),
      notify: vi.fn(),
      onNotificationsToggle: vi.fn(),
      onOpenSurface: vi.fn(() => off),
    },
  };
}

function updater() {
  const off = vi.fn();
  const state = { phase: 'idle' };
  return {
    off, state,
    bridgeUpdater: {
      getStatus: vi.fn(async () => state),
      check: vi.fn(async () => state),
      install: vi.fn(async () => state),
      onStatus: vi.fn(() => off),
    },
  };
}

describe('electronDesktopShell', () => {
  it('is null outside the Electron shell and for an incomplete bridge', () => {
    expect(electronDesktopShell({})).toBeNull();
    const { electronBridge } = bridge();
    for (const missing of ['onDeepLink', 'notify', 'onNotificationsToggle', 'onOpenSurface'] as const) {
      expect(electronDesktopShell({ electronBridge: { ...electronBridge, [missing]: undefined } })).toBeNull();
    }
  });

  it('forwards every call to the preload bridge and returns its unsubscribe functions', () => {
    const { electronBridge, off } = bridge();
    const shell = electronDesktopShell({ electronBridge });
    expect(shell?.host).toBe('electron');

    const onLink = vi.fn();
    const stopLinks = shell?.onDeepLink(onLink);
    expect(electronBridge.onDeepLink).toHaveBeenCalledWith(onLink);
    stopLinks?.();
    expect(off).toHaveBeenCalledTimes(1);

    shell?.notify('title', 'body');
    expect(electronBridge.notify).toHaveBeenCalledWith('title', 'body');

    const onToggle = vi.fn();
    shell?.onNotificationsToggle(onToggle);
    expect(electronBridge.onNotificationsToggle).toHaveBeenCalledWith(onToggle);

    const onSurface = vi.fn();
    shell?.onOpenSurface(onSurface)();
    expect(electronBridge.onOpenSurface).toHaveBeenCalledWith(onSurface);
    expect(off).toHaveBeenCalledTimes(2);
  });

  it('tolerates a bridge listener that returns no unsubscribe function', () => {
    const { electronBridge } = bridge();
    electronBridge.onDeepLink.mockReturnValue(undefined as never);
    const stop = electronDesktopShell({ electronBridge })?.onDeepLink(vi.fn());
    expect(() => stop?.()).not.toThrow();
  });

  it('coerces notification arguments to strings before they cross the bridge', () => {
    const { electronBridge } = bridge();
    electronDesktopShell({ electronBridge })?.notify(42 as unknown as string, null as unknown as string);
    expect(electronBridge.notify).toHaveBeenCalledWith('42', 'null');
  });

  it('exposes the updater only when the complete updater bridge is present', async () => {
    const { electronBridge } = bridge();
    expect(electronDesktopShell({ electronBridge })?.updater).toBeNull();

    const { bridgeUpdater, state, off } = updater();
    expect(electronDesktopShell({ electronBridge, bridgeUpdater: { ...bridgeUpdater, install: undefined } } as DesktopGlobals)?.updater).toBeNull();

    const shell = electronDesktopShell({ electronBridge, bridgeUpdater });
    await expect(shell?.updater?.getStatus()).resolves.toBe(state);
    await expect(shell?.updater?.check()).resolves.toBe(state);
    await expect(shell?.updater?.install()).resolves.toBe(state);
    const listener = vi.fn();
    shell?.updater?.onStatus(listener)();
    expect(bridgeUpdater.onStatus).toHaveBeenCalledWith(listener);
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('an updater bridge alone is not a desktop shell', () => {
    expect(electronDesktopShell({ bridgeUpdater: updater().bridgeUpdater })).toBeNull();
  });
});
