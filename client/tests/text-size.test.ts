// client/tests/text-size.test.ts — the person chooses how large text is (directive 11).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTextSize, setTextSize, TEXT_SIZES } from '../js/core/product-preferences.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tokens = readFileSync(path.join(ROOT, 'css/tokens.css'), 'utf8');
const cssFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? cssFiles(full) : name.endsWith('.css') ? [full] : [];
});

beforeEach(() => { localStorage.clear(); delete document.documentElement.dataset.textSize; });

describe('text size', () => {
  it('is standard by default, remembered, and set on the page', () => {
    expect(getTextSize()).toBe('standard');
    expect(setTextSize('large')).toBe('large');
    expect(document.documentElement.dataset.textSize).toBe('large');
    expect(getTextSize()).toBe('large');
    expect(setTextSize('huge' as never)).toBe('standard');
  });

  it('each size has a scale, and classic is the earlier look exactly', () => {
    for (const size of TEXT_SIZES) expect(tokens).toMatch(new RegExp(`:root\\[data-text-size="${size}"\\]\\s*\\{ --font-scale: [0-9.]+; \\}`));
    expect(tokens).toContain(':root[data-text-size="classic"]  { --font-scale: 1; }');
    expect(tokens).toContain('--text-base: calc(14px * var(--font-scale, 1));');
  });

  it('no stylesheet keeps a fixed font size that the setting would not change', () => {
    const files = cssFiles(path.join(ROOT, 'css'));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect(readFileSync(file, 'utf8').match(/font-size:\s*\d+(?:\.\d+)?px/g) ?? [], file).toEqual([]);
  });
});
