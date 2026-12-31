// D11-03-03: one scale of type sizes. The scale in css/tokens.css grows step by step and follows the
// person's text size (--font-scale); the product's stylesheets and components take every size from it,
// or at least follow the text size.

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKENS = fs.readFileSync(path.join(CLIENT, 'css/tokens.css'), 'utf8');
const STEPS = ['2xs', 'xs', 'sm', 'sm-p', 'base', 'md', 'lg', 'lg-p', 'xl', '2xl', '3xl'];

/** Font sizes as written, with the file they are in. */
function sizes(files: string[]): Array<{ file: string; value: string }> {
  return files.flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return [...text.matchAll(/font-size\s*:\s*([^;}"']+)/g)].map((m) => ({
      file: path.relative(CLIENT, file),
      value: m[1].trim().replace(/\s*!important$/, ''),
    }));
  });
}
const fromScale = (v: string) => /^var\(--(text|type)-[\w-]+\s*[,)]/.test(v);
const followsText = (v: string) => v.includes('var(--font-scale');
// A size relative to the words around it follows them, and so the text size.
const neutral = (v: string) => /^(0|inherit|100%|smaller|larger|\d*\.?\d+em)$/.test(v);

function walk(dir: string, ends: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(full, ends);
    return e.name.endsWith(ends) ? [full] : [];
  });
}

describe('one scale of type sizes', () => {
  it('grows step by step and follows the text size', () => {
    const px = STEPS.map((step) => {
      const m = TOKENS.match(new RegExp(`--text-${step}:\\s*calc\\(([\\d.]+)px \\* var\\(--font-scale, 1\\)\\)`));
      expect(m, step).not.toBeNull();
      return Number(m![1]);
    });
    for (let i = 1; i < px.length; i++) expect(px[i], STEPS[i]).toBeGreaterThan(px[i - 1]);
    // The named roles are steps of it, not sizes of their own.
    for (const m of TOKENS.matchAll(/--type-[\w-]+:\s*([^;]+);/g)) expect(fromScale(m[1].trim()), m[0]).toBe(true);
  });

  it('the stylesheets take every size from the scale or follow the text size', () => {
    const css = [...walk(path.join(CLIENT, 'css/modules'), '.css'), path.join(CLIENT, 'css/style.css')];
    const own = sizes(css).filter(({ value }) => !fromScale(value) && !followsText(value) && !neutral(value));
    expect(own).toEqual([]);
  });

  it('components take their sizes from the scale or follow the text size too', () => {
    const own = sizes(walk(path.join(CLIENT, 'js'), '.svelte'))
      .filter(({ value }) => !fromScale(value) && !followsText(value) && !neutral(value));
    expect(own).toEqual([]);
  });
});
