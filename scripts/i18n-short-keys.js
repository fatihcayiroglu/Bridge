'use strict';
// scripts/i18n-short-keys.js — short names for translation keys in the built web client (bundle budget).
//
// A key such as `ui_anketler_yuklenemedi` is there for people who read the sources; it was shipped twice, in the key list
// and where it is used. The build gives a key a short name when that cannot change anything: every place of the sources
// that has the key is the first argument of `t(`, written out. A key that is also put together, kept in a variable, named
// in a page or used in a rune module (.svelte.ts, which the Svelte plugin loads itself) keeps its name. Sources, tests and
// type checks see the real keys.
const fs = require('fs');
const path = require('path');

/** `t('key'`, `rawT("key"`; not `x.t(` or `foo_t(`. */
const CALL = /(?<![\w$.])((?:t|rawT)\(\s*)(['"`])([A-Za-z0-9_]+)\2(?=\s*[,)])/g;
const CODE = /\.(ts|js|mjs|svelte|html)$/;
const RUNE_MODULE = /\.svelte\.(ts|js)$/;
const NOT_SHIPPED = /[\\/]i18n[\\/][a-z]{2}\.ts$|\.dist\.html$|\.test\.|\.d\.ts$|[\\/]sw\.js$/;
const SKIPPED = new Set(['node_modules', 'dist', 'tests', '__tests__', 'coverage', 'vendor']);

function sourcesOf(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) out.push(...sourcesOf(full));
    } else if (CODE.test(entry.name) && !NOT_SHIPPED.test(full)) out.push(full);
  }
  return out;
}

/** What strings are put together from: `day_` of `day_${n}` and of 'day_' + n, `_title` of `${kind}_title`. */
function pieces(source) {
  const before = new Set();
  const after = new Set();
  // One plain word says nothing about keys, which are words joined by `_`.
  for (const m of source.matchAll(/([A-Za-z0-9_]+)(?=\$\{|['"`]\s*\+|['"`]\)?\.concat)/g)) if (m[1].includes('_')) before.add(m[1]);
  for (const m of source.matchAll(/(?:\}|\+\s*['"`])(_[A-Za-z0-9_]+)/g)) after.add(m[1]);
  return { before, after };
}

/** key -> short name, for the keys that may have one. `sources`: [{ name, text }]. */
function shortKeys(keys, sources) {
  const known = new Set(keys);
  const all = new Map();
  const called = new Map();
  const before = new Set();
  const after = new Set();
  const count = (map, word) => { if (known.has(word)) map.set(word, (map.get(word) ?? 0) + 1); };
  for (const { name, text } of sources) {
    for (const [word] of text.matchAll(/[A-Za-z0-9_]+/g)) count(all, word);
    if (!RUNE_MODULE.test(name) && !name.endsWith('.html')) for (const m of text.matchAll(CALL)) count(called, m[3]);
    const found = pieces(text);
    for (const word of found.before) before.add(word);
    for (const word of found.after) after.add(word);
  }
  const composed = (key) => [...before].some((b) => key.startsWith(b)) || [...after].some((a) => key.includes(a));
  const out = new Map();
  let n = 0;
  for (const key of keys) {
    if (!called.get(key) || called.get(key) !== all.get(key) || composed(key)) continue;
    let short = `$${(n++).toString(36)}`;
    while (known.has(short)) short = `$${(n++).toString(36)}`;
    if (short.length < key.length) out.set(key, short);
  }
  return out;
}

/** The source with the short names in its calls. */
function shorten(source, short) {
  return source.replace(CALL, (whole, call, quote, key) => (short.has(key) ? call + quote + short.get(key) + quote : whole));
}

module.exports = { shortKeys, shorten, sourcesOf, pieces };
