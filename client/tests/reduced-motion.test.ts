// When the system asks for less motion, nothing in the web client moves (D11-12-07): the duration tokens drop to
// nothing, and every animation and transition, of every element and pseudo-element, ends at once and runs once.
// Nothing in any style sheet that is loaded can give an animation back its time.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const css = (file: string) => fs.readFileSync(path.join(__dirname, '../css', file), 'utf8');
const block = (text: string, at: number) => {
  let depth = 0;
  for (let i = text.indexOf('{', at); i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(text.indexOf('{', at) + 1, i);
  }
  throw new Error('unclosed block');
};
const decls = (body: string) =>
  Object.fromEntries(body.split(';').map((d) => d.split(':').map((s) => s.trim())).filter((d) => d.length === 2 && d[0]));
const ms = (value: string) => (value.endsWith('ms') ? parseFloat(value) : parseFloat(value) * 1000);

describe('less motion on the web', () => {
  const tokens = css('tokens.css');
  const at = tokens.indexOf('@media (prefers-reduced-motion: reduce)');
  const media = block(tokens, at);

  it('takes the time out of every duration token', () => {
    expect(at).toBeGreaterThan(-1);
    const root = decls(block(media, media.indexOf(':root')));
    const named = [...tokens.slice(0, at).matchAll(/(--duration-[a-z]+)\s*:/g)].map((m) => m[1]!);
    expect(new Set(named).size).toBeGreaterThan(0);
    for (const token of new Set(named)) {
      expect(root[token], token).toBeDefined();
      expect(ms(root[token]!), token).toBeLessThanOrEqual(0.01);
    }
  });

  it('ends every animation and transition at once, for elements and pseudo-elements alike', () => {
    const start = media.indexOf('*, *::before, *::after');
    expect(start).toBeGreaterThan(-1);
    const all = decls(block(media, start));
    expect(all['animation-duration']).toBe('0.01ms !important');
    expect(all['transition-duration']).toBe('0.01ms !important');
    expect(all['animation-iteration-count']).toBe('1 !important');
    expect(all['scroll-behavior']).toBe('auto !important');
  });

  it('is not undone by any style sheet the page loads', () => {
    const loaded = [...css('style.css').matchAll(/@import\s+"\.\/([^"]+)"/g)].map((m) => m[1]!);
    expect(loaded[0]).toBe('tokens.css');
    for (const file of loaded.slice(1)) {
      let text = css(file);
      // A sheet may only take more motion away when less is asked for.
      for (let at = text.indexOf('@media (prefers-reduced-motion: reduce)'); at > -1;
        at = text.indexOf('@media (prefers-reduced-motion: reduce)')) {
        const inner = block(text, at);
        for (const m of inner.matchAll(/(?:animation|transition)\s*:\s*([^;}]*)/g)) expect(m[1]!.trim(), file).toMatch(/^none( !important)?$/);
        text = text.slice(0, at) + text.slice(text.indexOf(inner, at) + inner.length + 1);
      }
      expect(text, file).not.toMatch(/(animation|transition)(-duration)?\s*:[^;]*!important/);
    }
  });
});
