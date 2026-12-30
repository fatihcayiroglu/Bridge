// Colours for people who tell some colours apart less well (D29-02-06): each palette keeps words readable (4.5:1) on
// the surfaces they sit on and status dots visible (3:1), the three status colours stay apart from each other, the
// choice is kept on this device and reaches the page, and Settings > Appearance offers it.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { getColourVision, setColourVision } from '../js/core/product-preferences.ts';
import AppearanceTab from '../js/core/settings/tabs/AppearanceTab.svelte';
import { setLocale } from '../js/core/i18n/index.ts';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS = fs.readFileSync(path.join(CLIENT, 'css/modules/colour-vision.css'), 'utf8');

function block(selector: string): Record<string, string> {
  const at = CSS.indexOf(`${selector},`);
  expect(at).toBeGreaterThanOrEqual(0);
  const body = CSS.slice(CSS.indexOf('{', at) + 1, CSS.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const lum = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
// The surfaces words sit on (css/tokens.css): dark, amoled, aurora and midnight share the dark palette; light has its own.
const DARK_SURFACES = ['#0f1117', '#151720', '#1c1f2e', '#000000'];
const LIGHT_SURFACES = ['#ffffff', '#f0f2f9'];
const INK = { dark: '#0b1220', light: '#ffffff' };

describe('the colour vision palettes', () => {
  for (const vision of ['red-green', 'blue-yellow'] as const) {
    it(`${vision}: readable words, visible dots, and three colours that stay apart`, () => {
      const dark = block(`:root[data-colour-vision="${vision}"]`);
      const light = { ...dark, ...block(`:root[data-colour-vision="${vision}"][data-theme="light"]`) };
      for (const [palette, surfaces, ink] of [[dark, DARK_SURFACES, INK.dark], [light, LIGHT_SURFACES, INK.light]] as const) {
        for (const name of ['--green', '--red', '--danger', '--yellow']) {
          for (const surface of surfaces) expect(ratio(palette[name]!, surface), `${vision} ${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
        // A button filled with the danger colour carries the theme's own ink.
        expect(ratio(palette['--danger']!, ink)).toBeGreaterThanOrEqual(4.5);
        for (const name of ['--status-online', '--status-idle', '--status-dnd']) {
          for (const surface of surfaces) expect(ratio(palette[name]!, surface)).toBeGreaterThanOrEqual(3);
        }
        const three = [palette['--status-online']!, palette['--status-idle']!, palette['--status-dnd']!];
        expect(new Set(three).size).toBe(3);
        expect(palette['--danger']).toBe(palette['--status-dnd']);
        expect(palette['--green']).toBe(palette['--status-online']);
      }
    });
  }

  it('is in the stylesheet, after the themes, and what is worked out from the colours follows them', () => {
    const style = fs.readFileSync(path.join(CLIENT, 'css/style.css'), 'utf8');
    expect(style.indexOf('colour-vision.css')).toBeGreaterThan(style.indexOf('tokens.css'));
    expect(block(':root[data-colour-vision] ')).toMatchObject({ '--success': 'var(--green)', '--warning': 'var(--yellow)', '--danger-bg': 'var(--red-bg)' });
  });
});

describe('the colour vision choice', () => {
  afterEach(() => { cleanup(); setColourVision('typical'); });

  it('is kept on this device and reaches the page; an unknown value is the default', () => {
    expect(getColourVision()).toBe('typical');
    expect(document.documentElement.dataset.colourVision).toBeUndefined();
    let heard = '';
    const listen = (e: Event) => { heard = (e as CustomEvent<{ colourVision: string }>).detail.colourVision; };
    document.addEventListener('bridge:colour-vision-changed', listen);
    expect(setColourVision('red-green')).toBe('red-green');
    expect(document.documentElement.dataset.colourVision).toBe('red-green');
    expect(localStorage.getItem('bridge_colour_vision')).toBe('red-green');
    expect(heard).toBe('red-green');
    expect(getColourVision()).toBe('red-green');
    expect(setColourVision('purple' as never)).toBe('typical');
    expect(document.documentElement.dataset.colourVision).toBeUndefined();
    expect(localStorage.getItem('bridge_colour_vision')).toBeNull();
    localStorage.setItem('bridge_colour_vision', 'nonsense');
    expect(getColourVision()).toBe('typical');
    document.removeEventListener('bridge:colour-vision-changed', listen);
  });

  it('Settings > Appearance offers the three, and the one chosen is pressed', async () => {
    await setLocale('en');
    render(AppearanceTab, { store: { subscribe: () => () => undefined } as never });
    const red = screen.getByTestId('colour-vision-red-green');
    expect(screen.getByTestId('colour-vision-typical').getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(red);
    expect(red.getAttribute('aria-pressed')).toBe('true');
    expect(document.documentElement.dataset.colourVision).toBe('red-green');
    expect(red.textContent).toContain('Red and green');
    await fireEvent.click(screen.getByTestId('colour-vision-blue-yellow'));
    expect(document.documentElement.dataset.colourVision).toBe('blue-yellow');
    expect(document.querySelectorAll('.cv-swatch[data-vision="blue-yellow"]')).toHaveLength(3);
  });
});
