'use strict';
// scripts/i18n-compact.js — build-time compaction of the locale chunks (X-P8-J bundle budget).
//
// Measured 2026-11-25: the 10 locale chunks were 1,493 KB of the 3,494 KB shipped total, and every one of them
// repeated all 2,605 translation KEYS (~65 KB of key text per locale). This transform ships the key list ONCE, in a
// shared module, and each locale as an array of values in canonical key order. At runtime each locale module still
// default-exports exactly the same { key: value } table, so lookups and fallbacks are unchanged; the equivalence is
// pinned by scripts/release-integrity.test.js for all 10 locales.
//
// Only the build uses this; tests and type checks read the TypeScript sources directly.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { shortKeys, shorten, sourcesOf, givenByCalls } = require('./i18n-short-keys.js');

const LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'];
const KEYS_MODULE = 'bridge:i18n-keys';
const LOCALE_FILE = /[\\/]client[\\/]js[\\/]core[\\/]i18n[\\/](tr|en|es|ru|ja|ko|zh|pt|de|fr)\.ts$/;

/** The translations object of a locale source file (same extraction as scripts/check-i18n-usage.js). */
function readTable(file) {
  const src = fs.readFileSync(file, 'utf8');
  const m = /const\s+translations\s*:\s*Record<string,\s*string>\s*=\s*/.exec(src);
  if (!m) throw new Error(`${file}: translations object not found`);
  const start = m.index + m[0].length;
  const exportAt = src.indexOf('export default translations', start);
  const end = src.lastIndexOf(';', exportAt);
  if (exportAt < 0 || end < start) throw new Error(`${file}: translations object end not found`);
  // Refuse anything but a plain table + default export: the transform replaces the whole module.
  const rest = src.slice(0, m.index).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').trim() + src.slice(exportAt + 'export default translations'.length).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').replace(/[;\s]/g, '');
  if (rest) throw new Error(`${file}: unexpected code outside the translations table`);
  const table = vm.runInNewContext(`(${src.slice(start, end).trim()})`, Object.create(null), { timeout: 1500 });
  for (const [key, value] of Object.entries(table)) {
    if (typeof value !== 'string') throw new Error(`${file}: value of ${key} is not a string`);
  }
  return table;
}

/** Canonical key order: the English table's insertion order. */
function canonicalKeys(i18nDir) {
  return Object.keys(readTable(path.join(i18nDir, 'en.ts')));
}

function keysModule(keys) {
  return `export const I18N_KEYS = ${JSON.stringify(keys)};\n`;
}

/**
 * A locale module equivalent to `export default <table>`, using the shared key list. Keys in `omit` are left out of the
 * module; the build passes only the Turkish keys whose text every call writes out already (givenByCalls).
 */
function compactLocaleModule(table, keys, omit = new Set()) {
  const known = new Set(keys);
  // 0: the locale does not have this key. A number n: the same text as at n - 1, where that is shorter than writing it again.
  const first = new Map();
  const values = keys.map((k, i) => {
    if (!Object.prototype.hasOwnProperty.call(table, k) || omit.has(k)) return 0;
    const text = table[k];
    const at = first.get(text);
    if (at === undefined) { first.set(text, i); return text; }
    return String(at + 1).length < Buffer.byteLength(JSON.stringify(text)) ? at + 1 : text;
  });
  const extra = {};
  for (const k of Object.keys(table)) if (!known.has(k) && !omit.has(k)) extra[k] = table[k];
  return [
    `import { I18N_KEYS } from ${JSON.stringify(KEYS_MODULE)};`,
    `const V = ${JSON.stringify(values)};`,
    'const translations = {};',
    "for (let i = 0; i < I18N_KEYS.length; i++) if (V[i] !== 0) translations[I18N_KEYS[i]] = typeof V[i] === 'number' ? V[V[i] - 1] : V[i];",
    `Object.assign(translations, ${JSON.stringify(extra)});`,
    'export default translations;',
    '',
  ].join('\n');
}

/** esbuild plugin; keys are re-read on every build so watch mode never ships a stale list. */
function i18nCompactPlugin(i18nDir) {
  const clientDir = path.join(i18nDir, '../../..');
  let keys = null;
  let short = null;
  let sources = null;
  const current = () => (keys ??= canonicalKeys(i18nDir));
  const read = () => (sources ??= sourcesOf(clientDir).map((file) => ({ name: file, text: fs.readFileSync(file, 'utf8') })));
  const names = () => (short ??= shortKeys(current(), read()));
  // Turkish is written out in the calls themselves; its table keeps only what no call says (X-P8-J, 2026-12-28).
  const omitted = (file, table) => (/[\\/]tr\.ts$/.test(file) ? givenByCalls(current(), read(), table) : new Set());
  const plugin = {
    name: 'bridge-i18n-compact',
    setup(build) {
      build.onStart(() => { keys = null; short = null; sources = null; });
      build.onResolve({ filter: /^bridge:i18n-keys$/ }, () => ({ path: 'i18n-keys', namespace: 'bridge-i18n' }));
      build.onLoad({ filter: /.*/, namespace: 'bridge-i18n' }, () => ({ contents: keysModule(current().map((key) => names().get(key) ?? key)), loader: 'js' }));
      build.onLoad({ filter: LOCALE_FILE }, (args) => {
        const table = readTable(args.path);
        return {
        contents: compactLocaleModule(table, current(), omitted(args.path, table)),
        loader: 'js',
        watchFiles: [path.join(i18nDir, 'en.ts')],
        };
      });
      build.onLoad({ filter: /\.ts$/ }, (args) => (args.path.startsWith(clientDir + path.sep) && !args.path.endsWith('.svelte.ts')
        ? { contents: shorten(fs.readFileSync(args.path, 'utf8'), names()), loader: 'ts' }
        : undefined));
    },
  };
  // The Svelte plugin loads the components itself; this does the same for them.
  return { plugin, preprocess: { markup: ({ content }) => ({ code: shorten(content, names()) }) } };
}

module.exports = { LOCALES, KEYS_MODULE, LOCALE_FILE, readTable, canonicalKeys, keysModule, compactLocaleModule, i18nCompactPlugin };
