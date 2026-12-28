// D29-09-03 and D10-34-16: the Controls page of settings, the help page's tour and shortcuts, and the reach column.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';
import ControlsTab from '../js/core/settings/tabs/ControlsTab.svelte';
import HelpTab from '../js/core/settings/tabs/HelpTab.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry';
import { _forgetShortcutCache, currentShortcuts } from '../js/core/shortcuts/keymap';
import { getOneHanded, setOneHanded } from '../js/core/product-preferences';
import { mountReachBar, unmountReachBar } from '../js/core/ui/reach-bar';
import { t } from '../js/core/i18n/index';

const store = { setTab: vi.fn() } as never;

beforeEach(() => { localStorage.clear(); _forgetShortcutCache(); });
afterEach(() => {
  cleanup();
  localStorage.clear();
  _forgetShortcutCache();
  setOneHanded('off');
  unmountReachBar();
  for (const name of ['showOnboardingWizard', 'closeSettingsModal', 'openCommandPalette', 'navigateBack', 'getNavigationHistoryState']) BridgeRegistry.unregister(name);
});

const note = () => screen.getByTestId('kb-note').textContent ?? '';
const keys = (action: string) => document.querySelector(`[data-action="${action}"] .shortcut-keys`)?.textContent?.trim();

describe('the Controls page', () => {
  it('lists every shortcut as it is set now', () => {
    render(ControlsTab, { store });
    expect(document.querySelectorAll('.shortcut-row')).toHaveLength(6);
    expect(keys('palette')).toBe('Ctrl+K');
    expect(keys('back')).toBe('Alt+←');
    expect(screen.queryByTestId('kb-reset-all')).toBeNull();
  });

  it('takes the next keys pressed on Change, and nothing else on the page hears them', async () => {
    const elsewhere = vi.fn();
    window.addEventListener('keydown', elsewhere);
    render(ControlsTab, { store });
    const change = screen.getByTestId('kb-change-palette');
    await fireEvent.click(change);
    expect(change.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.keyDown(change, { key: 'Control', ctrlKey: true }); // a modifier alone: waits
    expect(change.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.keyDown(change, { key: 'j', ctrlKey: true });
    window.removeEventListener('keydown', elsewhere);
    expect(elsewhere).not.toHaveBeenCalled();
    expect(currentShortcuts().palette).toBe('Mod+J');
    expect(keys('palette')).toBe('Ctrl+J');
    expect(note()).toContain('Ctrl+J');
    expect(screen.getByTestId('kb-reset-palette')).toBeTruthy();
    expect(screen.getByTestId('kb-reset-all')).toBeTruthy();
  });

  it('says why keys are refused and keeps waiting', async () => {
    render(ControlsTab, { store });
    const change = screen.getByTestId('kb-change-palette');
    await fireEvent.click(change);
    await fireEvent.keyDown(change, { key: 'f', ctrlKey: true });
    expect(note()).toMatch(/Ctrl\+F/);
    expect(screen.getByTestId('kb-note').classList.contains('error')).toBe(true);
    await fireEvent.keyDown(change, { key: 'w', ctrlKey: true });
    expect(note()).toMatch(/Ctrl\+W/);
    await fireEvent.keyDown(change, { key: 'j', altKey: true });
    expect(note()).toMatch(/Alt\+J/);
    expect(change.getAttribute('aria-pressed')).toBe('true');
    expect(currentShortcuts().palette).toBe('Mod+K');
  });

  it('keeps the old keys on Esc, on a second click, on Tab and when the button loses focus', async () => {
    render(ControlsTab, { store });
    const change = screen.getByTestId('kb-change-search');
    await fireEvent.click(change);
    await fireEvent.keyDown(change, { key: 'Escape' });
    expect(change.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(change);
    await fireEvent.click(change);
    expect(change.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(change);
    await fireEvent.keyDown(change, { key: 'Tab' });
    expect(change.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(change);
    await fireEvent.blur(change);
    expect(change.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.keyDown(change, { key: 'j', ctrlKey: true }); // not waiting: ignored
    expect(currentShortcuts().search).toBe('Mod+F');
  });

  it('turns one off, puts it back, and puts them all back', async () => {
    render(ControlsTab, { store });
    await fireEvent.click(screen.getByTestId('kb-off-search'));
    expect(keys('search')).toBe(t('kb_none'));
    expect(currentShortcuts().search).toBeNull();
    await fireEvent.click(screen.getByTestId('kb-reset-search'));
    expect(keys('search')).toBe('Ctrl+F');
    // A default someone else has taken stays off, and that is said.
    const change = screen.getByTestId('kb-change-palette');
    await fireEvent.click(screen.getByTestId('kb-off-search'));
    await fireEvent.click(change);
    await fireEvent.keyDown(change, { key: 'f', ctrlKey: true });
    await fireEvent.click(screen.getByTestId('kb-reset-search'));
    expect(screen.getByTestId('kb-note').classList.contains('error')).toBe(true);
    await fireEvent.click(screen.getByTestId('kb-reset-all'));
    expect(keys('palette')).toBe('Ctrl+K');
    expect(keys('search')).toBe('Ctrl+F');
  });

  it('sets one-handed use on this device', async () => {
    render(ControlsTab, { store });
    expect(screen.getByTestId('one-handed-off').getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(screen.getByTestId('one-handed-left'));
    expect(getOneHanded()).toBe('left');
    expect(document.documentElement.dataset.oneHanded).toBe('left');
    expect(screen.getByTestId('one-handed-left').getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(screen.getByTestId('one-handed-off'));
    expect(document.documentElement.dataset.oneHanded).toBeUndefined();
    expect(localStorage.getItem('bridge_one_handed')).toBeNull();
  });
});

describe('the help page', () => {
  it('shows the tour again and the shortcuts as they are set', async () => {
    const show = vi.fn();
    const close = vi.fn();
    BridgeRegistry.register('showOnboardingWizard', show);
    BridgeRegistry.register('closeSettingsModal', close);
    const setTab = vi.fn();
    render(HelpTab, { store: { setTab } as never });
    await fireEvent.click(screen.getByTestId('help-show-tour'));
    expect(close).toHaveBeenCalled();
    expect(show).toHaveBeenCalled();
    expect(screen.getByTestId('help-start').textContent).toContain('Ctrl+K');
    await fireEvent.click(screen.getByTestId('help-change-shortcuts'));
    expect(setTab).toHaveBeenCalledWith('controls');
  });

  it('leaves the tour out where it is not there', () => {
    render(HelpTab, { store: { setTab: vi.fn() } as never });
    expect(screen.queryByTestId('help-show-tour')).toBeNull();
  });
});

describe('the reach column', () => {
  it('calls the same actions as the controls it stands for, and shows where back and forward can go', async () => {
    const palette = vi.fn();
    const back = vi.fn();
    BridgeRegistry.register('openCommandPalette', palette);
    BridgeRegistry.register('navigateBack', back);
    BridgeRegistry.register('getNavigationHistoryState', () => ({ canBack: true, canForward: false }));
    const bar = mountReachBar();
    expect(mountReachBar()).toBe(bar);
    expect(bar.getAttribute('aria-label')).toBeTruthy();
    const button = (id: string) => bar.querySelector<HTMLButtonElement>(`[data-reach="${id}"]`)!;
    expect(button('search').getAttribute('aria-label')).toBe(t('oh_reach_search'));
    button('search').click();
    expect(palette).toHaveBeenCalled();
    expect(button('back').disabled).toBe(false);
    expect(button('forward').disabled).toBe(true);
    button('back').click();
    expect(back).toHaveBeenCalled();
    button('settings').click(); // nothing registered: nothing happens, nothing throws
    BridgeRegistry.register('getNavigationHistoryState', () => ({ canBack: false, canForward: true }));
    document.dispatchEvent(new CustomEvent('bridge:navigation-history-changed'));
    await tick();
    expect(button('back').disabled).toBe(true);
    expect(button('forward').disabled).toBe(false);
  });

  it('is built once one-handed use is turned on', () => {
    unmountReachBar();
    expect(document.getElementById('reach-bar')).toBeNull();
    setOneHanded('right');
    expect(document.getElementById('reach-bar')).not.toBeNull();
  });
});
