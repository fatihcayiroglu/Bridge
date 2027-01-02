// Settings › Notifications › Sounds: every cue can be turned off and tried, the volume kept, and the ways
// without sound (a line on the screen, the screen reader, vibration) chosen on their own (D10-42-15).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';

const push = vi.hoisted(() => ({
  getWebPushState: vi.fn(async () => ({ supported: false, configured: false, subscribed: false, permission: 'default' })),
  enableWebPush: vi.fn(), disableWebPush: vi.fn(), sendTestWebPush: vi.fn(),
}));
vi.mock('../js/core/notifications/web-push-client.ts', () => push);

import NotificationsTab from '../js/core/settings/tabs/NotificationsTab.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { CUE_KINDS } from '../js/core/cues/cue-tones.ts';
import { CUE_PREFS_KEY, DEFAULT_CUE_PREFS, loadCuePrefs, saveCuePrefs } from '../js/core/cues/cue-policy.ts';

const card = () => document.querySelector<HTMLElement>('[data-testid="cue-sounds-card"]')!;
const kept = () => JSON.parse(localStorage.getItem(CUE_PREFS_KEY) ?? 'null');

beforeEach(() => {
  localStorage.clear();
  BridgeRegistry.register('apiFetch', vi.fn());
});
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); BridgeRegistry.unregister('cueSample'); });

describe('Sounds', () => {
  it('has a switch and a sample for every cue, each with a name', async () => {
    render(NotificationsTab, { props: { store: {} as never } });
    await waitFor(() => expect(card()).toBeTruthy());
    for (const kind of CUE_KINDS) {
      const row = card().querySelector(`[data-testid="cue-row-${kind}"]`)!;
      const toggle = row.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(toggle.getAttribute('aria-label')).toBeTruthy();
      expect(row.querySelector('button:not([role])')!.getAttribute('aria-label')).toContain(toggle.getAttribute('aria-label')!);
    }
  });

  it('works when the browser denies access to the localStorage property', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const onChange = vi.fn();
    globalThis.addEventListener('bridge:cue-prefs', onChange);
    try {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get: () => { throw new DOMException('Storage blocked', 'SecurityError'); },
      });

      expect(loadCuePrefs()).toEqual(DEFAULT_CUE_PREFS);
      const updated = saveCuePrefs({ ...DEFAULT_CUE_PREFS, volume: 35 });
      expect(updated.volume).toBe(35);
      expect(onChange).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.removeEventListener('bridge:cue-prefs', onChange);
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('keeps a cue turned off, and the ways without sound', async () => {
    render(NotificationsTab, { props: { store: {} as never } });
    await waitFor(() => expect(card()).toBeTruthy());
    const mention = card().querySelector<HTMLButtonElement>('[data-testid="cue-row-mention"] [role="switch"]')!;
    await fireEvent.click(mention);
    expect(mention.getAttribute('aria-checked')).toBe('false');
    expect(kept().sound.mention).toBe(false);
    expect(loadCuePrefs().sound.call).toBe(true);

    const switches = [...card().querySelectorAll<HTMLButtonElement>('[role="switch"]')].slice(CUE_KINDS.length);
    // Every message in channels, a line on the screen, the screen reader.
    expect(switches.map(s => s.getAttribute('aria-checked'))).toEqual(['false', 'true', 'true']);
    await fireEvent.click(switches[1]);
    expect(kept().show).toBe(false);
    expect(kept().announce).toBe(true);
  });

  it('keeps the volume and plays a sample at it', async () => {
    const sample = vi.fn();
    BridgeRegistry.register('cueSample', sample);
    render(NotificationsTab, { props: { store: {} as never } });
    await waitFor(() => expect(card()).toBeTruthy());
    const range = card().querySelector<HTMLInputElement>('input[type="range"]')!;
    await fireEvent.input(range, { target: { value: '30' } });
    await fireEvent.change(range, { target: { value: '30' } });
    expect(kept().volume).toBe(30);
    expect(range.getAttribute('aria-valuetext')).toBe('30 %');
    await fireEvent.click(card().querySelector<HTMLButtonElement>('[data-testid="cue-row-call"] button:not([role])')!);
    expect(sample).toHaveBeenCalledWith('call', 30);
  });
});
