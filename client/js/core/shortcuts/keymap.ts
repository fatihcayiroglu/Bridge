// D29-09-03 — keyboard shortcuts a person can change.
//
// One table of what Bridge's own global shortcuts do, with a default for each. A person may give an action another
// combination or none at all; that choice is kept on this device only (localStorage), like the other presentation
// preferences in product-preferences.ts. It decides nothing on the server and grants nothing.
//
// Combinations are written as "Mod+Shift+K": Mod is Cmd on Apple systems and Ctrl elsewhere, so one table serves both.
// Either key counts as Mod on every system, as the fixed shortcuts before did (Ctrl+K on a Mac opened the palette too).
// The key is the event's `key` for letters, digits and punctuation, and its name for the rest (ArrowLeft, Escape…).

export const SHORTCUT_ACTIONS = ['palette', 'settings', 'search', 'searchAlt', 'back', 'forward', 'mute', 'deafen'] as const;
export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number];

/** What each action does by default. These were the fixed shortcuts before they could be changed. */
export const DEFAULT_SHORTCUTS: Readonly<Record<ShortcutAction, string>> = Object.freeze({
  palette: 'Mod+K',
  settings: 'Mod+,',
  search: 'Mod+F',
  searchAlt: 'Mod+Shift+K',
  back: 'Alt+ArrowLeft',
  forward: 'Alt+ArrowRight',
  mute: 'Mod+Shift+M',
  deafen: 'Mod+Shift+D',
});

/** Where the words for each action are, in the i18n tables. */
export const SHORTCUT_LABEL_KEYS: Readonly<Record<ShortcutAction, string>> = {
  palette: 'kb_action_palette',
  settings: 'kb_action_settings',
  search: 'kb_action_search',
  searchAlt: 'kb_action_search_alt',
  back: 'kb_action_back',
  forward: 'kb_action_forward',
  mute: 'kb_action_mute',
  deafen: 'kb_action_deafen',
};

const STORAGE_KEY = 'bridge_shortcuts_v1';
const CHANGED_EVENT = 'bridge:shortcuts-changed';
const MODIFIERS = ['Mod', 'Alt', 'Shift'] as const;
type Modifier = (typeof MODIFIERS)[number];

/** Keys that mean nothing on their own: a combination needs a key that is not one of these. */
const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift', 'AltGraph', 'CapsLock', 'Fn', 'OS', 'Hyper', 'Super']);
const NAMED_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', 'Escape', 'Tab',
  'Backspace', 'Delete', 'Insert', 'Space', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

/**
 * Combinations a page cannot or should not take from the browser or the system: closing, opening and reloading tabs
 * and windows, quitting, the address bar, printing and the browser's own history. Taking one would leave a person
 * without a way they rely on, so they are refused when a person picks them.
 */
const RESERVED = new Set([
  'Mod+W', 'Mod+T', 'Mod+N', 'Mod+Q', 'Mod+R', 'Mod+L', 'Mod+P', 'Mod+Shift+T', 'Mod+Shift+N', 'Mod+Shift+W',
  'Mod+Shift+R', 'Mod+Tab', 'Mod+Shift+Tab', 'Alt+F4', 'Alt+Tab', 'F5', 'F11', 'Mod+H', 'Mod+M',
]);

/**
 * Keys that are typing: alone or with Shift they write in every text box, and with Option (Alt) a Mac writes letters
 * such as å and ø, as AltGr does on many other keyboards. Such a shortcut would fire while a person writes.
 */
function isTyping(mods: readonly Modifier[], key: string): boolean {
  const writing = mods.every((m) => m === 'Shift' || m === 'Alt');
  if (!writing) return false;
  if (mods.includes('Alt')) return key.length === 1;
  return key.length === 1 || key === 'Space' || key === 'Enter' || key === 'Backspace' || key === 'Delete' || key === 'Tab';
}

export function isApple(): boolean {
  const nav = globalThis.navigator as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  const platform = nav?.userAgentData?.platform || nav?.platform || '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function keyName(key: string): string {
  if (key === ' ') return 'Space';
  if (key.length === 1) return key.toUpperCase();
  return key;
}

/** A combination in its one written form, or null when it is not one. */
export function normalizeCombo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('+').map((p) => p.trim());
  // "Mod++" means Mod and the plus key.
  if (raw.endsWith('++')) { parts.splice(parts.length - 2, 2, '+'); }
  if (parts.length === 0 || parts.some((p) => p === '')) return null;
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1);
  const seen = new Set<string>();
  for (const m of mods) {
    if (!(MODIFIERS as readonly string[]).includes(m) || seen.has(m)) return null;
    seen.add(m);
  }
  const name = keyName(key);
  if (MODIFIER_KEYS.has(name)) return null;
  if (name.length !== 1 && !NAMED_KEYS.has(name)) return null;
  const ordered = MODIFIERS.filter((m) => seen.has(m));
  return [...ordered, name].join('+');
}

/** The combination a key press makes, written as the table writes it; null for a modifier pressed alone. */
export function comboFromEvent(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>, apple = isApple()): string | null {
  if (!event.key || MODIFIER_KEYS.has(event.key)) return null;
  const mods: Modifier[] = [];
  void apple;
  if (event.ctrlKey || event.metaKey) mods.push('Mod');
  if (event.altKey) mods.push('Alt');
  // Shift changes what `key` is for punctuation (Shift+, is "<"); it is part of the combination only for letters and named keys.
  const name = keyName(event.key);
  if (event.shiftKey && (name.length !== 1 || /[A-Z]/.test(name))) mods.push('Shift');
  return normalizeCombo([...mods, name].join('+'));
}

/** How a combination reads to a person on this system: ⌘⇧K on a Mac, Ctrl+Shift+K elsewhere. */
export function formatCombo(combo: string | null, apple = isApple()): string {
  if (!combo) return '';
  const parts = combo === 'Mod++' ? ['Mod', '+'] : combo.split('+');
  const words: Record<string, string> = apple
    ? { Mod: '⌘', Alt: '⌥', Shift: '⇧', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Enter: '↩', Escape: 'Esc', Backspace: '⌫', Delete: '⌦', Tab: '⇥' }
    : { Mod: 'Ctrl', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc' };
  const shown = parts.map((p) => words[p] ?? p);
  return apple ? shown.join('') : shown.join('+');
}

export type ShortcutTable = Record<ShortcutAction, string | null>;

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function readOverrides(): Partial<Record<ShortcutAction, string | null>> {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Partial<Record<ShortcutAction, string | null>> = {};
    for (const action of SHORTCUT_ACTIONS) {
      if (!Object.prototype.hasOwnProperty.call(parsed, action)) continue;
      const value = (parsed as Record<string, unknown>)[action];
      if (value === null) out[action] = null;
      else {
        const combo = normalizeCombo(value);
        if (combo && !RESERVED.has(combo)) out[action] = combo;
      }
    }
    return out;
  } catch { return {}; }
}

let cache: ShortcutTable | null = null;

/** What each action is set to now: the person's choice where they made one, the default otherwise. */
export function currentShortcuts(): ShortcutTable {
  if (cache) return cache;
  const overrides = readOverrides();
  const table = {} as ShortcutTable;
  for (const action of SHORTCUT_ACTIONS) {
    table[action] = Object.prototype.hasOwnProperty.call(overrides, action) ? overrides[action]! : DEFAULT_SHORTCUTS[action];
  }
  // Two actions on one combination: an older or edited copy can hold that. The first in the table keeps it.
  const taken = new Set<string>();
  for (const action of SHORTCUT_ACTIONS) {
    const combo = table[action];
    if (!combo) continue;
    if (taken.has(combo)) table[action] = null; else taken.add(combo);
  }
  cache = table;
  return table;
}

export type SetShortcutResult =
  | { ok: true; table: ShortcutTable }
  | { ok: false; reason: 'invalid' | 'reserved' | 'typing' | 'taken'; by?: ShortcutAction };

function write(table: ShortcutTable): void {
  const overrides: Partial<Record<ShortcutAction, string | null>> = {};
  for (const action of SHORTCUT_ACTIONS) if (table[action] !== DEFAULT_SHORTCUTS[action]) overrides[action] = table[action];
  try {
    if (Object.keys(overrides).length) storage()?.setItem(STORAGE_KEY, JSON.stringify(overrides));
    else storage()?.removeItem(STORAGE_KEY);
  } catch { /* A full or closed storage keeps the choice for this visit only. */ }
  cache = table;
  globalThis.document?.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: { table } }));
}

/** Gives an action a combination, or none (null). Refuses what would take the browser's keys, typing, or another action's keys. */
export function setShortcut(action: ShortcutAction, combo: string | null): SetShortcutResult {
  if (!(SHORTCUT_ACTIONS as readonly string[]).includes(action)) return { ok: false, reason: 'invalid' };
  const table = { ...currentShortcuts() };
  if (combo === null) { table[action] = null; write(table); return { ok: true, table }; }
  const normal = normalizeCombo(combo);
  if (!normal) return { ok: false, reason: 'invalid' };
  if (RESERVED.has(normal)) return { ok: false, reason: 'reserved' };
  const parts = normal === 'Mod++' ? ['Mod', '+'] : normal.split('+');
  if (isTyping(parts.slice(0, -1) as Modifier[], parts[parts.length - 1]!)) return { ok: false, reason: 'typing' };
  const by = SHORTCUT_ACTIONS.find((other) => other !== action && table[other] === normal);
  if (by) return { ok: false, reason: 'taken', by };
  table[action] = normal;
  write(table);
  return { ok: true, table };
}

/** Puts one action, or every action, back to Bridge's default. A default that another action has taken now is left empty. */
export function resetShortcuts(action?: ShortcutAction): ShortcutTable {
  const table = { ...currentShortcuts() };
  const actions = action ? [action] : [...SHORTCUT_ACTIONS];
  if (!action) { for (const a of SHORTCUT_ACTIONS) table[a] = DEFAULT_SHORTCUTS[a]; write(table); return table; }
  for (const a of actions) {
    const combo = DEFAULT_SHORTCUTS[a];
    table[a] = SHORTCUT_ACTIONS.some((other) => other !== a && table[other] === combo) ? null : combo;
  }
  write(table);
  return table;
}

/** Whether a key press is the combination an action is set to now. */
export function shortcutMatches(action: ShortcutAction, event: KeyboardEvent, apple = isApple()): boolean {
  const combo = currentShortcuts()[action];
  if (!combo) return false;
  return comboFromEvent(event, apple) === combo;
}

export function onShortcutsChanged(listener: (table: ShortcutTable) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<{ table: ShortcutTable }>).detail.table);
  globalThis.document?.addEventListener(CHANGED_EVENT, handler);
  return () => globalThis.document?.removeEventListener(CHANGED_EVENT, handler);
}

/** Forgets what was read, for tests and for another account on this device. */
export function _forgetShortcutCache(): void { cache = null; }

/** Whether a key press comes from a place where a person types, where Alt with an arrow moves the caret. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as (HTMLElement & { isContentEditable?: boolean }) | null;
  if (!el || typeof el !== 'object' || !('tagName' in el)) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName).toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag !== 'input') return false;
  const type = String((el as HTMLInputElement).type || 'text').toLowerCase();
  return !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image'].includes(type);
}

if (globalThis.window) {
  globalThis.window.addEventListener('storage', (event) => { if (event.key === STORAGE_KEY) cache = null; });
}
