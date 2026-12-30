// client/tests/space-model.test.ts — Bridge Spaces (D10-16): kinds, what a space may hold, shortcuts.
import { describe, it, expect } from 'vitest';
import {
  LIMITS, PRESETS, SHORTCUT_ACTIONS, SPACE_KINDS, actionOfCombo, comboOfEvent, effectiveSpace, makeSpace,
  newSpaceId, normalizeCombo, normalizeOverride, normalizeSpace, refusedCombo,
} from '../js/core/spaces/space-model.ts';

const key = (over: Partial<KeyboardEvent>) => ({ key: 'a', code: 'KeyA', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...over });

describe('kinds of space', () => {
  it('each of the nine kinds starts as a valid space with its own values', () => {
    expect(SPACE_KINDS).toEqual(['gaming', 'work', 'study', 'social', 'creator', 'streaming', 'focus', 'minimal', 'custom']);
    for (const kind of SPACE_KINDS) {
      const s = makeSpace(kind, `  ${kind}  `, 42);
      expect(s.kind).toBe(kind);
      expect(s.name).toBe(kind);
      expect(s.updatedAt).toBe(42);
      expect(normalizeSpace(s)).toEqual(s);
    }
    expect(PRESETS.focus.notifications.dnd).toBe(true);
    expect(PRESETS.study.presence).toBe('dnd');
    expect(PRESETS.streaming.notifications.show).toBe(false);
    expect(PRESETS.minimal.modules.pins).toBe(false);
    expect(PRESETS.gaming.shortcuts.toggleMute).toBe('Alt+M');
    expect(makeSpace('custom', '   ').name).toBe('custom');
  });

  it('gives every space its own id', () => {
    const ids = new Set(Array.from({ length: 20 }, () => newSpaceId()));
    expect(ids.size).toBe(20);
    const crypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    try { expect(newSpaceId()).toMatch(/^sp_[0-9a-f]{16}$/); }
    finally { Object.defineProperty(globalThis, 'crypto', { value: crypto, configurable: true }); }
  });
});

describe('reading a space from anywhere', () => {
  it('refuses a space without an id or a name', () => {
    expect(normalizeSpace(null)).toBeNull();
    expect(normalizeSpace({ id: 'x', name: 'a' })).toBeNull();
    expect(normalizeSpace({ id: 'sp_ok', name: '  ' })).toBeNull();
    expect(normalizeSpace([])).toBeNull();
  });

  it('keeps only valid values and takes the kind’s own for the rest', () => {
    const s = normalizeSpace({
      id: 'sp_one', name: 'n'.repeat(80), kind: 'nope', theme: 'pink',
      layout: { mode: 'wide', density: 'x', textSize: 'huge', memberList: 'yes' },
      widgets: ['clock', 'clock', 'radio', 'timer'],
      modules: { pins: false, other: true },
      notifications: { dnd: 1, quiet: { enabled: true, start: '25:00', end: '07:30' }, channelMessages: true, show: 'no' },
      presence: 'busy',
      audio: { volume: 300, sounds: { mention: false, nope: true }, vibrate: true },
      performance: 'turbo',
      shortcuts: { toggleMute: 'alt+m', toggleDeafen: 'Alt+M', inbox: 'Ctrl+K', saved: 'x', friends: 'F2' },
      pinned: [
        { kind: 'channel', id: 'c1', serverId: 's1', label: '#a' },
        { kind: 'channel', id: 'c1', serverId: 's1', label: '#a again' },
        { kind: 'channel', id: 'c2', label: '#no community' },
        { kind: 'dm', id: 'u1', label: 'Ada', serverId: 'ignored' },
        { kind: 'server', id: '', label: 'nothing' },
        'junk',
      ],
      workflows: [
        { serverId: 's1', workflowId: 'w1', label: 'Hello' },
        { serverId: 's1', workflowId: 'w1', label: 'Twice' },
        { serverId: 's1', workflowId: 'w2' },
      ],
      updatedAt: -4,
    })!;
    expect(s.name).toHaveLength(LIMITS.name);
    expect(s.kind).toBe('custom');
    expect(s.theme).toBe('system');
    expect(s.layout).toEqual({ mode: 'classic', density: 'comfortable', textSize: 'standard', memberList: true });
    expect(s.widgets).toEqual(['clock', 'timer']);
    expect(s.modules).toEqual({ pins: false, pages: true, channelSearch: true, voiceMessages: true, scheduledMessages: true });
    expect(s.notifications).toEqual({ dnd: false, quiet: { enabled: true, start: '22:00', end: '07:30' }, channelMessages: true, show: true });
    expect(s.presence).toBe('keep');
    expect(s.audio.volume).toBe(100);
    expect(s.audio.sounds.mention).toBe(false);
    expect(s.audio.sounds.message).toBe(true);
    expect(s.performance).toBe('balanced');
    // The same keys twice: the first action keeps them. Ctrl+K belongs to Bridge, a bare letter to typing.
    expect(s.shortcuts).toEqual({ toggleMute: 'Alt+M', friends: 'F2' });
    expect(s.pinned).toEqual([{ kind: 'channel', id: 'c1', serverId: 's1', label: '#a' }, { kind: 'dm', id: 'u1', label: 'Ada' }]);
    expect(s.workflows).toEqual([{ serverId: 's1', workflowId: 'w1', label: 'Hello' }]);
    expect(s.updatedAt).toBe(0);
  });

  it('holds at most twelve places and six workflows', () => {
    const s = normalizeSpace({
      id: 'sp_many', name: 'Many',
      pinned: Array.from({ length: 20 }, (_, i) => ({ kind: 'server', id: `s${i}`, label: `S${i}` })),
      workflows: Array.from({ length: 9 }, (_, i) => ({ serverId: 's', workflowId: `w${i}`, label: `W${i}` })),
      widgets: 'clock',
    })!;
    expect(s.pinned).toHaveLength(LIMITS.pinned);
    expect(s.workflows).toHaveLength(LIMITS.workflows);
    expect(s.widgets).toEqual(PRESETS.custom.widgets);
  });
});

describe('what one device does for itself', () => {
  it('keeps only valid changes', () => {
    expect(normalizeOverride(null)).toEqual({});
    expect(normalizeOverride({ layout: { mode: 'x' }, performance: 'x', audio: { volume: null }, widgets: 'x' })).toEqual({});
    expect(normalizeOverride({
      layout: { mode: 'focus', density: 'compact', textSize: 'large', memberList: false },
      performance: 'saver', audio: { volume: '35', vibrate: true }, widgets: ['notes', 'x'],
    })).toEqual({
      layout: { mode: 'focus', density: 'compact', textSize: 'large', memberList: false },
      performance: 'saver', audio: { volume: 35, vibrate: true }, widgets: ['notes'],
    });
  });

  it('wins over the shared values on this device only', () => {
    const s = makeSpace('gaming', 'Games');
    expect(effectiveSpace(s, undefined)).toBe(s);
    const here = effectiveSpace(s, { layout: { density: 'comfortable' }, performance: 'saver', audio: { volume: 10 }, widgets: [] });
    expect(here.layout).toEqual({ ...s.layout, density: 'comfortable' });
    expect(here.performance).toBe('saver');
    expect(here.audio).toEqual({ ...s.audio, volume: 10 });
    expect(here.widgets).toEqual([]);
    expect(effectiveSpace(s, {}).widgets).toEqual(s.widgets);
  });
});

describe('keyboard shortcuts', () => {
  it('writes every combination one way', () => {
    expect(normalizeCombo('shift + ctrl + f')).toBe('Ctrl+Shift+F');
    expect(normalizeCombo('Control+Cmd+1')).toBe('Ctrl+Meta+1');
    expect(normalizeCombo('win+arrowup')).toBe('Meta+ArrowUp');
    expect(normalizeCombo('alt+ ')).toBeNull();
    expect(normalizeCombo('Alt+Space')).toBe('Alt+Space');
    expect(normalizeCombo('Alt+/')).toBe('Alt+/');
    expect(normalizeCombo('f12')).toBe('F12');
    expect(normalizeCombo('Alt+Esc')).toBe('Alt+Escape');
    expect(normalizeCombo('Alt+A+B')).toBeNull();
    expect(normalizeCombo('Alt+Tab')).toBeNull();
    expect(normalizeCombo('alt+pagedown')).toBe('Alt+PageDown');
    expect(normalizeCombo('Alt')).toBeNull();
    expect(normalizeCombo('Ctrl+Alt+Shift+Meta+A')).toBeNull();
    expect(normalizeCombo('')).toBeNull();
    expect(normalizeCombo(3)).toBeNull();
  });

  it('reads a key press, with Alt by the key itself', () => {
    expect(comboOfEvent(key({ key: 'Alt', altKey: true }))).toBeNull();
    expect(comboOfEvent(key({ key: 'µ', code: 'KeyM', altKey: true }))).toBe('Alt+M');
    expect(comboOfEvent(key({ key: '¡', code: 'Digit1', altKey: true }))).toBe('Alt+1');
    expect(comboOfEvent(key({ key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+F');
    expect(comboOfEvent(key({ key: 'F3', code: 'F3' }))).toBe('F3');
    expect(comboOfEvent(key({ key: 'x', code: '', altKey: true }))).toBe('Alt+X');
  });

  it('refuses what the browser, the system or Bridge already do, and a key without a modifier', () => {
    expect(refusedCombo('Ctrl+K')).toBe('reserved');
    expect(refusedCombo('Ctrl+Shift+M')).toBe('reserved');
    expect(refusedCombo('Escape')).toBe('reserved');
    expect(refusedCombo('Shift+A')).toBe('needs_modifier');
    expect(refusedCombo('A')).toBe('needs_modifier');
    expect(refusedCombo('F2')).toBeNull();
    expect(refusedCombo('Alt+M')).toBeNull();
  });

  it('finds the action of a combination in a space', () => {
    expect(actionOfCombo({ shortcuts: { inbox: 'Alt+I' } }, 'Alt+I')).toBe('inbox');
    expect(actionOfCombo({ shortcuts: { inbox: 'Alt+I' } }, 'Alt+J')).toBeNull();
    expect(SHORTCUT_ACTIONS).toContain('nextSpace');
  });
});
