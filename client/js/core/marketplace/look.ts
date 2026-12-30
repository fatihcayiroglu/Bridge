// client/js/core/marketplace/look.ts — a theme from the marketplace in the browser. It is data (docs/MARKETPLACE.md): one of the
// themes Bridge has, an accent, and colours. Only colours of surfaces and ordinary text are taken; those of warnings, of errors and of
// encryption cannot be changed, and colours that could not be read are left out altogether.

import { applyTheme, forgetStoredTheme, isTheme, readStoredTheme, systemTheme, writeStoredTheme, type ThemeId } from '../theme-store.ts';

export const LOOK_KEY = 'bridge:look:v1';
export interface ActiveLook { packageId: string; version: string; theme: ThemeId; vars: Record<string, string>; /** What was chosen before; null: like the system. */ before?: ThemeId | null }

/** Paints of the native client (app/src/theme.rs) and what they are here. */
const TOKENS: Readonly<Record<string, readonly string[]>> = {
  aside: ['--bg-0', '--surface-rail'], panel: ['--bg-1', '--surface-sidebar', '--surface-members'], ground: ['--bg-2', '--surface-content'],
  raised: ['--bg-3', '--surface-chrome'], here: ['--bg-4'], button: ['--bg-5'], field: ['--bg-input'],
  line: ['--border'], edge: ['--border-strong'], text: ['--text-primary'], muted: ['--text-muted', '--text-2'],
};
const VARS = new Set([...Object.values(TOKENS).flat(), '--bg-rgb', '--brand-h', '--brand-s']);
/** The themes of the native client that the browser does not have. */
const NEAREST: Readonly<Record<string, ThemeId>> = { contrast: 'amoled', minimal: 'dark', glass: 'midnight', classic: 'dark' };
const ACCENTS: Readonly<Record<string, string>> = { harbor: '#5aa9f7', teal: '#2fc4b2', violet: '#9b87f5', rose: '#f472a5', amber: '#f5a623' };
/** What a surface looks like when the theme does not say: like the one it lies on. Never as in the theme below, on which these words were not tried. */
const LIKE: ReadonlyArray<[string, string]> = [['panel', 'ground'], ['aside', 'panel'], ['raised', 'ground'], ['field', 'aside'], ['here', 'raised'], ['button', 'here']];
const HEX = /^#[0-9a-f]{6}$/i;
const VALUE = /^(?:#[0-9a-f]{6}|\d{1,3}%?|\d{1,3},\d{1,3},\d{1,3})$/i;

const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG 2.2, 1.4.3. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function hueAndSaturation(hex: string): [number, number] {
  const [r, g, b] = rgb(hex).map((v) => v / 255) as [number, number, number];
  const [max, min] = [Math.max(r, g, b), Math.min(r, g, b)];
  const d = max - min;
  if (!d) return [0, 0];
  const l = (max + min) / 2;
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [Math.round(h * 60), Math.round((d / (1 - Math.abs(2 * l - 1))) * 100)];
}

/** `plain`: the colours could not be read and were left out. */
export function readLook(look: unknown): { theme: ThemeId; vars: Record<string, string>; plain: boolean } {
  const { theme, accent, colors } = (look && typeof look === 'object' ? look : {}) as { theme?: unknown; accent?: unknown; colors?: unknown };
  const base: ThemeId = isTheme(theme) ? theme : NEAREST[String(theme)] ?? 'dark';
  const vars: Record<string, string> = {};
  const tint = typeof accent !== 'string' ? undefined : HEX.test(accent) ? accent : ACCENTS[accent];
  if (tint) { const [h, s] = hueAndSaturation(tint); vars['--brand-h'] = String(h); vars['--brand-s'] = `${s}%`; }
  const mine = Object.entries(colors && typeof colors === 'object' ? colors : {}).filter(([name, value]) => Object.prototype.hasOwnProperty.call(TOKENS, name) && typeof value === 'string' && HEX.test(value)) as Array<[string, string]>;
  if (!mine.length) return { theme: base, vars, plain: false };
  const given = new Map(mine);
  // Words and what they stand on come together: with only one of them nobody knows what it would look like in this theme.
  if (!given.has('text') || !given.has('muted') || !given.has('ground')) return { theme: base, vars, plain: true };
  for (const [name, like] of LIKE) if (!given.has(name)) given.set(name, given.get(like)!);
  const readable = (word: string, grounds: string[]): boolean => grounds.every((name) => contrast(given.get(word)!, given.get(name)!) >= 4.5);
  if (!readable('text', ['aside', 'panel', 'ground', 'raised', 'field', 'here', 'button']) || !readable('muted', ['aside', 'panel', 'ground', 'raised', 'field'])) return { theme: base, vars, plain: true };
  for (const [name, value] of given) for (const token of TOKENS[name]!) vars[token] = value;
  vars['--bg-rgb'] = rgb(given.get('ground')!).join(',');
  return { theme: base, vars, plain: false };
}

const holders = (): HTMLElement[] => [document.documentElement, document.body].filter(Boolean);
const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

export function activeLook(): ActiveLook | null {
  try {
    const saved = JSON.parse(store()?.getItem(LOOK_KEY) ?? 'null') as ActiveLook | null;
    if (!saved || !isTheme(saved.theme) || typeof saved.packageId !== 'string' || !saved.vars || typeof saved.vars !== 'object' || (saved.before != null && !isTheme(saved.before))) return null;
    return Object.entries(saved.vars).every(([name, value]) => VARS.has(name) && typeof value === 'string' && VALUE.test(value)) ? saved : null;
  } catch { return null; }
}
export function showLook(look: ActiveLook): void {
  for (const holder of holders()) { for (const name of VARS) holder.style.removeProperty(name); for (const [name, value] of Object.entries(look.vars)) holder.style.setProperty(name, value); }
}
export function wearLook(worn: ActiveLook): void {
  // One after another: what comes back is still the person's own.
  const now = activeLook();
  const look: ActiveLook = { ...worn, before: now ? now.before : readStoredTheme() };
  applyTheme(look.theme);
  writeStoredTheme(look.theme);
  try { store()?.setItem(LOOK_KEY, JSON.stringify(look)); } catch { /* full or closed: it lasts until the page is left */ }
  showLook(look);
}
/** Takes it off and brings back what the person had chosen before. */
export function restoreLook(): void {
  const before = activeLook()?.before;
  takeOffLook();
  if (before === undefined) return; // worn before this was written down
  if (before) writeStoredTheme(before); else forgetStoredTheme();
  applyTheme(before ?? systemTheme());
}
/** Leaves the theme below: somebody has chosen a theme of Bridge. */
export function takeOffLook(): void {
  try { store()?.removeItem(LOOK_KEY); } catch { /* nothing kept */ }
  for (const holder of holders()) for (const name of VARS) holder.style.removeProperty(name);
}
