import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setLocale } from '../js/core/i18n/index.ts';
import { percent } from '../js/core/i18n/reactive.svelte.ts';

const root = join(__dirname, '../js');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return sources(path);
  return /\.(ts|svelte)$/.test(entry.name) ? [path] : [];
});

/** Without a locale the browser's language is used, not the one chosen in Bridge. */
const BROWSER_LANGUAGE = /toLocale(?:Date|Time)?String\(\s*(?:\)|\[\]|undefined)|new Intl\.\w+\(\s*(?:\)|\[\]|undefined)/;

describe('the words themselves', () => {
  it('hold no HTML entities: they are written as text, so "&amp;" would be read as it stands', () => {
    const folder = join(root, 'core/i18n');
    const found = readdirSync(folder).filter((name) => /^[a-z]{2}\.ts$/.test(name))
      .flatMap((name) => readFileSync(join(folder, name), 'utf8').split('\n').filter((line) => /&(amp|lt|gt|quot|nbsp|#\d+);/.test(line)).map((line) => `${name}: ${line.trim()}`));
    expect(found).toEqual([]);
  });
});

describe('dates and numbers', () => {
  it('are never written in the language of the browser', () => {
    const found = sources(root).flatMap((path) => readFileSync(path, 'utf8').split('\n')
      .flatMap((line, i) => (BROWSER_LANGUAGE.test(line) ? [`${path.slice(root.length)}:${i + 1}`] : [])));
    expect(found).toEqual([]);
  });

  it('put the percent sign where the language puts it', async () => {
    const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, ' ');
    await setLocale('tr');
    expect(plain(percent(12.5))).toBe('%12,5');
    await setLocale('en');
    expect(plain(percent(12.5))).toBe('12.5%');
    await setLocale('de');
    expect(plain(percent(12.5))).toBe('12,5 %');
    await setLocale('tr');
  });
});
