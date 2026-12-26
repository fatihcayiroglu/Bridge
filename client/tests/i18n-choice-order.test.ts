// The language and its texts change together, whatever arrives when: the last choice counts, and nothing that comes late is put
// under another language. Each test has a module of its own, as each page has.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'auth_wait_left';
const gates = vi.hoisted(() => ({ held: new Map<string, Promise<void>>(), broken: new Set<string>() }));
const table = async (loc: string) => {
  if (gates.broken.has(loc)) throw new Error('offline');
  await gates.held.get(loc);
  return { default: { auth_wait_left: `${loc}: {time}` } };
};
vi.mock('../js/core/i18n/ru.ts', () => table('ru'));
vi.mock('../js/core/i18n/de.ts', () => table('de'));
vi.mock('../js/core/i18n/pt.ts', () => table('pt'));
vi.mock('../js/core/i18n/ja.ts', () => table('ja'));
vi.mock('../js/core/i18n/en.ts', () => table('en'));
vi.mock('../js/core/i18n/locale-sync.ts', () => ({ reportLocaleToServer: vi.fn() }));

function hold(loc: string): () => void {
  let open!: () => void;
  gates.held.set(loc, new Promise((done) => { open = done; }));
  return open;
}
const start = async (saved: string) => { vi.resetModules(); localStorage.setItem('bridge_locale', saved); return import('../js/core/i18n/index.ts'); };
beforeEach(() => { gates.held.clear(); gates.broken.clear(); });

describe('choosing a language', () => {
  it('keeps the last choice when the one before arrives later', async () => {
    const { setLocale, t, locale, localeReady } = await start('en');
    await localeReady;
    const open = hold('ru');
    const first = setLocale('ru');
    await setLocale('de');
    const told: string[] = [];
    locale.subscribe((l) => told.push(`${l} ${t(KEY)}`));
    open();
    await first;
    expect([locale.current, t(KEY), document.documentElement.lang, localStorage.getItem('bridge_locale')]).toEqual(['de', 'de: {time}', 'de', 'de']);
    expect(told).toEqual(['de de: {time}']);
  });

  it('does not put the first table under a language that was chosen meanwhile', async () => {
    const open = hold('pt');
    const { setLocale, t, locale, localeReady } = await start('pt');
    await setLocale('ja');
    open();
    await localeReady;
    expect([locale.current, t(KEY), document.documentElement.lang]).toEqual(['ja', 'ja: {time}', 'ja']);
  });

  it('going back while another one loads stays where it is', async () => {
    const { setLocale, t, locale, localeReady } = await start('de');
    await localeReady;
    const open = hold('ru');
    const away = setLocale('ru');
    await setLocale('de');
    open();
    await away;
    expect([locale.current, t(KEY), locale.loading]).toEqual(['de', 'de: {time}', false]);
  });

  it('tells every listener the language together with its texts', async () => {
    const { setLocale, t, locale, localeReady } = await start('en');
    await localeReady;
    const told: string[] = [];
    locale.subscribe((l) => told.push(`${l}|${t(KEY)}`));
    for (const l of ['ru', 'de', 'ja', 'pt', 'en'] as const) await setLocale(l);
    expect(told).toEqual(['en', 'ru', 'de', 'ja', 'pt', 'en'].map((l) => `${l}|${l}: {time}`));
  });
});
