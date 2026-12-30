// Easier reading (D10-34-14): the spacing of WCAG 2.2 SC 1.4.12 and the British Dyslexia Association's style guide,
// a plain face that needs no download, bold for emphasis, code left as it is; kept on this device, reaching the page,
// and offered in Settings > Appearance.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { getReadingStyle, initProductPreferences, setReadingStyle } from '../js/core/product-preferences.ts';
import AppearanceTab from '../js/core/settings/tabs/AppearanceTab.svelte';
import { setLocale } from '../js/core/i18n/index.ts';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS = fs.readFileSync(path.join(CLIENT, 'css/modules/reading-ease.css'), 'utf8');
const TOKENS = fs.readFileSync(path.join(CLIENT, 'css/tokens.css'), 'utf8');

function rule(selector: string): Record<string, string> {
  const at = CSS.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  const body = CSS.slice(CSS.indexOf('{', at) + 1, CSS.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

beforeAll(async () => { await setLocale('en'); });
afterEach(() => { cleanup(); localStorage.clear(); delete document.documentElement.dataset.reading; });

describe('the easier reading style', () => {
  it('spaces letters, words, lines and paragraphs at least as WCAG 1.4.12 asks', () => {
    const vars = rule(':root[data-reading="easy"]');
    expect(parseFloat(vars['--reading-letter-spacing']!)).toBeGreaterThanOrEqual(0.12);
    expect(parseFloat(vars['--reading-word-spacing']!)).toBeGreaterThanOrEqual(0.16);
    expect(parseFloat(vars['--reading-line-height']!)).toBeGreaterThanOrEqual(1.5);
    expect(parseFloat(vars['--reading-paragraph-spacing']!)).toBeGreaterThanOrEqual(2);
    expect(rule(':root[data-reading="easy"] body')).toEqual({ 'letter-spacing': 'var(--reading-letter-spacing)', 'word-spacing': 'var(--reading-word-spacing)' });
    expect(CSS).toMatch(/\.msg-text,[\s\S]*?line-height: var\(--reading-line-height\);\s*text-align: start;/);
  });

  it('uses a plain sans-serif face that computers already have, and loads nothing', () => {
    expect(rule(':root[data-reading="easy"]')['--font-sans']).toBe('var(--font-reading)');
    const stack = /--font-reading:\s*([^;]+);/.exec(TOKENS)![1]!;
    expect(stack.split(',')[0]!.trim()).toBe('Verdana');
    expect(stack.trim().endsWith('sans-serif')).toBe(true);
    expect(CSS).not.toMatch(/@font-face|url\(|@import/);
  });

  it('shows emphasis in bold, not italics, and leaves code as it is', () => {
    expect(CSS).toMatch(/:root\[data-reading="easy"\] em,[\s\S]*?font-style: normal;\s*font-weight: 700;/);
    expect(CSS).toMatch(/:root\[data-reading="easy"\] code,[\s\S]*?letter-spacing: normal;\s*word-spacing: normal;/);
    expect(CSS).not.toMatch(/--font-mono/);
  });

  it('is in the stylesheet after the themes and the colour palettes', () => {
    const style = fs.readFileSync(path.join(CLIENT, 'css/style.css'), 'utf8');
    expect(style.indexOf('reading-ease.css')).toBeGreaterThan(style.indexOf('colour-vision.css'));
    expect(style.indexOf('colour-vision.css')).toBeGreaterThan(style.indexOf('tokens.css'));
  });
});

describe('the reading preference', () => {
  it('is standard until chosen, is kept on this device, and reaches the page', () => {
    expect(getReadingStyle()).toBe('standard');
    let heard = '';
    document.addEventListener('bridge:reading-style-changed', (e) => { heard = (e as CustomEvent).detail.reading; }, { once: true });
    expect(setReadingStyle('easy')).toBe('easy');
    expect(heard).toBe('easy');
    expect(localStorage.getItem('bridge_reading')).toBe('easy');
    expect(document.documentElement.dataset.reading).toBe('easy');
    delete document.documentElement.dataset.reading;
    initProductPreferences();
    expect(document.documentElement.dataset.reading).toBe('easy');
    expect(setReadingStyle('odd' as never)).toBe('standard');
    expect(localStorage.getItem('bridge_reading')).toBeNull();
    expect(document.documentElement.dataset.reading).toBeUndefined();
  });

  it('is offered in Settings > Appearance', async () => {
    initProductPreferences();
    render(AppearanceTab, { props: { store: {} as never } });
    const easy = screen.getByTestId('reading-easy');
    expect(screen.getByText('Reading')).toBeTruthy();
    expect(easy.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(easy);
    expect(easy.getAttribute('aria-pressed')).toBe('true');
    expect(document.documentElement.dataset.reading).toBe('easy');
    await fireEvent.click(screen.getByTestId('reading-standard'));
    expect(document.documentElement.dataset.reading).toBeUndefined();
  });
});
