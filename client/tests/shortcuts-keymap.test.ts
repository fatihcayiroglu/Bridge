// D29-09-03: keyboard shortcuts a person can change (js/core/shortcuts/keymap.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTIONS,
  _forgetShortcutCache,
  comboFromEvent,
  currentShortcuts,
  formatCombo,
  isTypingTarget,
  normalizeCombo,
  onShortcutsChanged,
  resetShortcuts,
  setShortcut,
  shortcutMatches,
} from '../js/core/shortcuts/keymap';

const key = (k: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) =>
  new KeyboardEvent('keydown', { key: k, ...mods });

beforeEach(() => { localStorage.clear(); _forgetShortcutCache(); });
afterEach(() => { localStorage.clear(); _forgetShortcutCache(); });

describe('combinations', () => {
  it('have one written form', () => {
    expect(normalizeCombo('shift+mod+k')).toBeNull(); // modifiers are named as written
    expect(normalizeCombo('Shift+Mod+k')).toBe('Mod+Shift+K');
    expect(normalizeCombo('Mod++')).toBe('Mod++');
    expect(normalizeCombo('Alt+ArrowLeft')).toBe('Alt+ArrowLeft');
    expect(normalizeCombo('Mod+ ')).toBeNull();
    expect(normalizeCombo('Mod+Shift')).toBeNull();
    expect(normalizeCombo('Mod+Mod+K')).toBeNull();
    expect(normalizeCombo('Mod+Spaceship')).toBeNull();
    expect(normalizeCombo('')).toBeNull();
    expect(normalizeCombo(42)).toBeNull();
  });

  it('are read from a key press, Ctrl or Cmd being Mod on every system', () => {
    expect(comboFromEvent(key('k', { ctrlKey: true }), false)).toBe('Mod+K');
    expect(comboFromEvent(key('k', { metaKey: true }), true)).toBe('Mod+K');
    expect(comboFromEvent(key('k', { metaKey: true }), false)).toBe('Mod+K');
    expect(comboFromEvent(key('K', { ctrlKey: true, shiftKey: true }), false)).toBe('Mod+Shift+K');
    expect(comboFromEvent(key('ArrowLeft', { altKey: true }), false)).toBe('Alt+ArrowLeft');
    expect(comboFromEvent(key(' ', { ctrlKey: true }), false)).toBe('Mod+Space');
    // Shift is part of what punctuation is, not a modifier of it: Shift+, is "<".
    expect(comboFromEvent(key('<', { ctrlKey: true, shiftKey: true }), false)).toBe('Mod+<');
    expect(comboFromEvent(key('Shift', { shiftKey: true }), false)).toBeNull();
    expect(comboFromEvent(key('', {}), false)).toBeNull();
  });

  it('read as a person expects on each system', () => {
    expect(formatCombo('Mod+Shift+K', true)).toBe('⌘⇧K');
    expect(formatCombo('Mod+Shift+K', false)).toBe('Ctrl+Shift+K');
    expect(formatCombo('Alt+ArrowLeft', true)).toBe('⌥←');
    expect(formatCombo('Alt+ArrowLeft', false)).toBe('Alt+←');
    expect(formatCombo('Mod++', false)).toBe('Ctrl++');
    expect(formatCombo(null)).toBe('');
  });
});

describe('the table', () => {
  it('starts with the shortcuts Bridge always had', () => {
    expect(currentShortcuts()).toEqual(DEFAULT_SHORTCUTS);
    expect(shortcutMatches('palette', key('k', { ctrlKey: true }), false)).toBe(true);
    expect(shortcutMatches('settings', key(',', { metaKey: true }), true)).toBe(true);
    expect(shortcutMatches('search', key('f', { ctrlKey: true }), false)).toBe(true);
    expect(shortcutMatches('search', key('F', { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(shortcutMatches('searchAlt', key('K', { ctrlKey: true, shiftKey: true }), false)).toBe(true);
    expect(shortcutMatches('back', key('ArrowLeft', { altKey: true }), false)).toBe(true);
    expect(shortcutMatches('forward', key('ArrowRight', { altKey: true }), false)).toBe(true);
  });

  it('takes a new combination, keeps it on this device and says so', () => {
    const heard: unknown[] = [];
    const stop = onShortcutsChanged((table) => heard.push(table.palette));
    expect(setShortcut('palette', 'Mod+J')).toMatchObject({ ok: true });
    stop();
    expect(heard).toEqual(['Mod+J']);
    expect(JSON.parse(localStorage.getItem('bridge_shortcuts_v1')!)).toEqual({ palette: 'Mod+J' });
    expect(shortcutMatches('palette', key('j', { ctrlKey: true }), false)).toBe(true);
    expect(shortcutMatches('palette', key('k', { ctrlKey: true }), false)).toBe(false);
    _forgetShortcutCache();
    expect(currentShortcuts().palette).toBe('Mod+J');
  });

  it('refuses the browser\'s keys, typing and another action\'s keys', () => {
    expect(setShortcut('palette', 'Mod+W')).toEqual({ ok: false, reason: 'reserved' });
    expect(setShortcut('palette', 'Mod+Shift+T')).toEqual({ ok: false, reason: 'reserved' });
    expect(setShortcut('palette', 'J')).toEqual({ ok: false, reason: 'typing' });
    expect(setShortcut('palette', 'Shift+J')).toEqual({ ok: false, reason: 'typing' });
    expect(setShortcut('palette', 'Alt+J')).toEqual({ ok: false, reason: 'typing' });
    expect(setShortcut('palette', 'Space')).toEqual({ ok: false, reason: 'typing' });
    expect(setShortcut('palette', 'Mod+F')).toEqual({ ok: false, reason: 'taken', by: 'search' });
    expect(setShortcut('palette', 'Mod+Hyper')).toEqual({ ok: false, reason: 'invalid' });
    expect(setShortcut('nothing' as never, 'Mod+J')).toEqual({ ok: false, reason: 'invalid' });
    expect(currentShortcuts()).toEqual(DEFAULT_SHORTCUTS);
  });

  it('allows a named key with Alt, and keys that type nothing', () => {
    expect(setShortcut('back', 'Alt+ArrowUp')).toMatchObject({ ok: true });
    expect(setShortcut('forward', 'F2')).toMatchObject({ ok: true });
    expect(currentShortcuts()).toMatchObject({ back: 'Alt+ArrowUp', forward: 'F2' });
  });

  it('turns one off, and puts one or all back', () => {
    setShortcut('search', null);
    expect(currentShortcuts().search).toBeNull();
    expect(shortcutMatches('search', key('f', { ctrlKey: true }), false)).toBe(false);
    // Its default may now be someone else's: then it stays off rather than take it.
    expect(setShortcut('palette', 'Mod+F')).toMatchObject({ ok: true });
    expect(resetShortcuts('search').search).toBeNull();
    expect(resetShortcuts('palette').palette).toBe('Mod+K');
    expect(resetShortcuts('search').search).toBe('Mod+F');
    setShortcut('back', 'F2');
    expect(resetShortcuts()).toEqual(DEFAULT_SHORTCUTS);
    expect(localStorage.getItem('bridge_shortcuts_v1')).toBeNull();
  });

  it('reads an edited or older copy safely', () => {
    localStorage.setItem('bridge_shortcuts_v1', JSON.stringify({ palette: 'Mod+F', search: 'Mod+W', back: 7, forward: null, nonsense: 'Mod+J' }));
    _forgetShortcutCache();
    const table = currentShortcuts();
    // The reserved and broken ones fall back to defaults; two on one combination keep it for the first.
    expect(table.palette).toBe('Mod+F');
    expect(table.search).toBeNull();
    expect(table.back).toBe('Alt+ArrowLeft');
    expect(table.forward).toBeNull();
    for (const bad of ['[', '[1]', 'null']) {
      localStorage.setItem('bridge_shortcuts_v1', bad);
      _forgetShortcutCache();
      expect(currentShortcuts()).toEqual(DEFAULT_SHORTCUTS);
    }
  });

  it('forgets what it read when another window changes it', () => {
    expect(currentShortcuts().palette).toBe('Mod+K');
    localStorage.setItem('bridge_shortcuts_v1', JSON.stringify({ palette: 'Mod+J' }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'bridge_shortcuts_v1' }));
    expect(currentShortcuts().palette).toBe('Mod+J');
  });

  it('knows every action', () => {
    expect(SHORTCUT_ACTIONS).toEqual(Object.keys(DEFAULT_SHORTCUTS));
  });
});

describe('where a person types', () => {
  it('is a text box, a text area, a select or something editable', () => {
    const make = (html: string) => { const box = document.createElement('div'); box.innerHTML = html; return box.firstElementChild as HTMLElement; };
    expect(isTypingTarget(make('<input>'))).toBe(true);
    expect(isTypingTarget(make('<input type="search">'))).toBe(true);
    expect(isTypingTarget(make('<textarea></textarea>'))).toBe(true);
    expect(isTypingTarget(make('<select></select>'))).toBe(true);
    const editable = make('<div contenteditable="true"></div>');
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    expect(isTypingTarget(editable)).toBe(true);
    expect(isTypingTarget(make('<input type="checkbox">'))).toBe(false);
    expect(isTypingTarget(make('<button></button>'))).toBe(false);
    expect(isTypingTarget(window)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});
