// The sign-in, sign-up and recovery screens (client/css/modules/auth.css) in every theme: each pair of words
// and what is behind them, as that stylesheet draws them, has the contrast WCAG 2.2 AA asks for (1.4.3).
// Colours with transparency are laid over what is under them first. A colour the stylesheet starts to use
// for words without a pair here makes this test fail, so a pair cannot be left out quietly.

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKENS = fs.readFileSync(path.join(CLIENT, 'css/tokens.css'), 'utf8');
const AUTH = fs.readFileSync(path.join(CLIENT, 'css/modules/auth.css'), 'utf8');

const THEMES = ['dark', 'light', 'amoled', 'aurora', 'midnight', 'contrast'] as const;
type Rgba = [number, number, number, number];

function blocks(selector: RegExp): string[] {
  const out: string[] = [];
  const re = new RegExp(`${selector.source}[^{]*\\{([\\s\\S]*?)\\n\\}`, 'g');
  for (const m of TOKENS.matchAll(re)) out.push(m[1]);
  return out;
}

function readVar(theme: string, name: string): string | null {
  const search = [...blocks(/(?:^|\n):root/), ...blocks(new RegExp(`\\[data-theme="${theme}"\\]`))];
  let found: string | null = null;
  for (const b of search) {
    const re = new RegExp(`(?:^|\\n)\\s*${name.replace(/-/g, '\\-')}\\s*:\\s*([^;]+);`, 'g');
    for (const m of b.matchAll(re)) found = m[1].trim();
  }
  return found;
}

/** `var(--a, var(--b))` and `hsl(var(--h), ...)` resolved in one theme. */
function resolve(theme: string, value: string, depth = 0): string {
  if (depth > 6) return value;
  let out = value;
  for (;;) {
    const m = out.match(/var\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*(?:\([^()]*\))*[^()]*\))*))?\)/);
    if (!m) return out.trim();
    const own = readVar(theme, m[1]);
    const used = own ?? (m[2] !== undefined ? m[2] : '');
    out = out.replace(m[0], resolve(theme, used, depth + 1));
  }
}

/** Splits at the commas that are not inside brackets. */
function args(inside: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < inside.length; i++) {
    if (inside[i] === '(') depth++;
    else if (inside[i] === ')') depth--;
    else if (inside[i] === ',' && depth === 0) { out.push(inside.slice(start, i).trim()); start = i + 1; }
  }
  out.push(inside.slice(start).trim());
  return out;
}

function colour(theme: string, value: string): Rgba {
  const v = resolve(theme, value).toLowerCase();
  if (v === 'white') return [255, 255, 255, 1];
  if (v === 'black') return [0, 0, 0, 1];
  const mix = v.match(/^color-mix\(\s*in srgb\s*,([\s\S]*)\)$/);
  if (mix) {
    const [one, two] = args(mix[1]);
    const share = (part: string) => part.match(/^(.*?)\s+([\d.]+)%$/);
    const a = share(one), b = share(two);
    const pa = a ? +a[2] / 100 : b ? 1 - +b[2] / 100 : 0.5;
    const ca = colour(theme, a ? a[1] : one), cb = colour(theme, b ? b[1] : two);
    return [0, 1, 2, 3].map((i) => ca[i] * pa + cb[i] * (1 - pa)) as Rgba;
  }
  const hex = v.match(/^#([0-9a-f]{6})$/);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgb = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+))?\s*\)$/);
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3], rgb[4] === undefined ? 1 : +rgb[4]];
  const hsl = v.match(/^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*(?:,\s*([\d.]+))?\s*\)$/);
  if (hsl) {
    const h = +hsl[1] / 360, s = +hsl[2] / 100, l = +hsl[3] / 100;
    const f = (n: number) => {
      const k = (n + h * 12) % 12;
      const a = s * Math.min(l, 1 - l);
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)))));
    };
    return [f(0), f(8), f(4), hsl[4] === undefined ? 1 : +hsl[4]];
  }
  throw new Error(`${theme}: ${value} is ${v}, not a colour this test reads`);
}

/** What is seen: each layer laid over the one before, from the bottom. */
function seen(theme: string, layers: string[]): Rgba {
  let under: Rgba = colour(theme, layers[0]);
  for (const layer of layers.slice(1)) {
    const [r, g, b, a] = colour(theme, layer);
    under = [r * a + under[0] * (1 - a), g * a + under[1] * (1 - a), b * a + under[2] * (1 - a), 1];
  }
  return under;
}

const lum = ([r, g, b]: Rgba) => {
  const f = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a: Rgba, b: Rgba) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const PAGE = ['var(--bg-1)'];
const CARD = ['var(--bg-3)'];
/** Words, and what is under them from the bottom up, as auth.css draws them. */
const PAIRS: Array<{ where: string; words: string; under: string[] }> = [
  // On the card.
  { where: 'titles, field words, the caps lock line', words: 'var(--text-primary)', under: CARD },
  { where: 'help, notes, labels, the strength line', words: 'var(--text-2)', under: CARD },
  { where: 'hints and the divider', words: 'var(--text-3)', under: CARD },
  { where: 'the wait line and account names', words: 'var(--text-secondary)', under: CARD },
  { where: 'links and terms', words: 'var(--text-link, var(--brand))', under: CARD },
  { where: 'a lost pairing', words: 'var(--danger-text)', under: CARD },
  { where: 'the second button', words: 'var(--text-1)', under: CARD },
  { where: 'the second button under a pointer', words: 'var(--text-1)', under: ['var(--bg-4)'] },
  // Fields and tabs lie on the page colour, inside the card too.
  { where: 'what is typed in a field', words: 'var(--text-primary)', under: PAGE },
  { where: 'fields of older forms', words: 'var(--text-1)', under: PAGE },
  { where: 'a tab', words: 'var(--text-primary)', under: PAGE },
  { where: 'a tab under a pointer', words: 'var(--text-primary)', under: ['var(--bg-4)'] },
  { where: 'the language and theme choice', words: 'var(--text-2)', under: PAGE },
  { where: 'the brand line under the page glow', words: 'var(--text-2)', under: [...PAGE, 'var(--brand-bg)'] },
  { where: 'an account picture', words: 'var(--text-primary)', under: ['var(--bg-5)'] },
  // Filled things.
  { where: 'the chosen tab, the first button, the logo', words: 'var(--text-on-solid)', under: ['var(--brand-ink, var(--brand))'] },
  { where: 'the first button under a pointer', words: 'var(--text-on-solid)', under: ['var(--brand-ink-hover)'] },
  { where: 'an error', words: 'var(--danger-text)', under: [...CARD, 'var(--red-bg)'] },
  { where: 'a success', words: 'var(--text-primary)', under: [...CARD, 'var(--green-bg)'] },
  { where: 'a danger button, also under a pointer', words: 'var(--danger-text)', under: [...CARD, 'var(--red-bg)'] },
];

describe('the sign-in screens have AA contrast in every theme', () => {
  it('every colour of words in auth.css is one of the pairs here', () => {
    const used = new Set([...AUTH.matchAll(/(?<![-\w])color\s*:\s*([^;}]+)/g)].map((m) => m[1].trim()));
    const checked = new Set(PAIRS.map((p) => p.words));
    // The glow's own colour paints lines, not words; currentColor and inherit follow a checked pair.
    const notWords = new Set(['var(--brand)', 'inherit', 'currentColor', 'transparent']);
    const missing = [...used].filter((c) => !checked.has(c) && !notWords.has(c) && !c.startsWith('var(--qr'));
    expect(missing).toEqual([]);
  });

  for (const theme of THEMES) {
    it(theme, () => {
      const low = PAIRS.map((p) => ({ ...p, ratio: ratio(seen(theme, ['var(--bg-1)', p.words]), seen(theme, p.under)) }))
        .filter((p) => p.ratio < 4.5)
        .map((p) => `${p.where}: ${p.words} on ${p.under.join(' + ')} = ${p.ratio.toFixed(2)}`);
      expect(low).toEqual([]);
    });
  }
});
