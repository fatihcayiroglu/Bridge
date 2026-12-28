// D29-09-05: back and forward the same way everywhere — the keys a person set, a mouse's side buttons, the header's
// arrows — and Alt with an arrow left to a text box, where it moves the caret.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import '../js/core/navigation-history.ts';
import { _forgetShortcutCache, setShortcut } from '../js/core/shortcuts/keymap';

const opened: string[] = [];
const state = () => BridgeRegistry.call<{ canBack: boolean; canForward: boolean; index: number }>('getNavigationHistoryState')!;
const record = (channelId: string) => BridgeRegistry.call('recordNavigationLocation', { type: 'channel', channelId });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  _forgetShortcutCache();
  document.body.innerHTML = '<button id="btn-nav-back"></button><button id="btn-nav-forward"></button><input id="box">';
  opened.length = 0;
  BridgeRegistry.register('navigateToChannel', (id: string) => { opened.push(id); return true; });
  BridgeRegistry.call('resetNavigationHistory');
});

afterEach(() => {
  BridgeRegistry.call('resetNavigationHistory');
  BridgeRegistry.unregister('navigateToChannel');
  localStorage.clear();
  _forgetShortcutCache();
});

const backButton = () => document.getElementById('btn-nav-back') as HTMLButtonElement;
const forwardButton = () => document.getElementById('btn-nav-forward') as HTMLButtonElement;

describe('back and forward', () => {
  it('paint the header arrows whenever the place changes', async () => {
    expect(backButton().disabled).toBe(true);
    expect(forwardButton().disabled).toBe(true);
    record('a'); record('b');
    expect(backButton().disabled).toBe(false);
    expect(backButton().getAttribute('aria-disabled')).toBe('false');
    expect(forwardButton().disabled).toBe(true);
    await BridgeRegistry.call('navigateBack');
    expect(opened).toEqual(['a']);
    expect(backButton().disabled).toBe(true);
    expect(forwardButton().disabled).toBe(false);
    await BridgeRegistry.call('navigateForward');
    expect(opened).toEqual(['a', 'b']);
    BridgeRegistry.call('resetNavigationHistory');
    expect(backButton().disabled).toBe(true);
  });

  it('follow a mouse\'s side buttons only while there is somewhere to go', async () => {
    const press = (button: number) => { const event = new MouseEvent('mouseup', { button, cancelable: true }); window.dispatchEvent(event); return event; };
    expect(press(3).defaultPrevented).toBe(false); // nothing to go back to: the browser's own button keeps working
    record('a'); record('b');
    expect(press(3).defaultPrevented).toBe(true);
    await settle();
    expect(opened).toEqual(['a']);
    expect(press(4).defaultPrevented).toBe(true);
    await settle();
    expect(opened).toEqual(['a', 'b']);
    expect(press(4).defaultPrevented).toBe(false);
    expect(press(0).defaultPrevented).toBe(false);
  });

  it('follow the keys a person set, and leave Alt with an arrow to a text box', async () => {
    record('a'); record('b');
    const box = document.getElementById('box')!;
    const inBox = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    box.dispatchEvent(inBox);
    expect(inBox.defaultPrevented).toBe(false);
    await settle();
    expect(opened).toEqual([]);
    setShortcut('back', 'Mod+[');
    const old = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true });
    window.dispatchEvent(old);
    expect(old.defaultPrevented).toBe(false);
    const fresh = new KeyboardEvent('keydown', { key: '[', ctrlKey: true, cancelable: true });
    window.dispatchEvent(fresh);
    expect(fresh.defaultPrevented).toBe(true);
    await settle();
    expect(opened).toEqual(['a']);
    expect(state().canForward).toBe(true);
  });
});
