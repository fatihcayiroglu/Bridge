#!/usr/bin/env node
// The texts of the native phones, from the one catalogue of ten languages (ADR-0018):
//   node native-mobile/tools/strings.mjs           writes Android's strings.xml and iOS's Localizable.strings
//   node native-mobile/tools/strings.mjs --check   fails when what is written differs from what the catalogue says
// It also writes the games' own lines in ten languages for the shared core (rust/bridge-play/src/hud_texts.rs), which
// translates them for the phones as the desktop client does.
// Which texts: native-mobile/strings.map. Placeholders `{name}` become `%1$s` (Android) and `%1$@` (iOS), numbered in
// the order of the English text, so every language may put them where its grammar wants them.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const CATALOG = join(repo, 'prototypes/gpui-client/app/src/i18n/catalog.rs');
// Column order of the catalogue, and the folders of each platform.
export const LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'];
const ANDROID = { en: 'values', tr: 'values-tr', es: 'values-es', ru: 'values-ru', ja: 'values-ja', ko: 'values-ko', zh: 'values-zh', pt: 'values-pt', de: 'values-de', fr: 'values-fr' };
const IOS = { en: 'en', tr: 'tr', es: 'es', ru: 'ru', ja: 'ja', ko: 'ko', zh: 'zh-Hans', pt: 'pt', de: 'de', fr: 'fr' };

function unescapeRust(s) {
  return s.replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
}

export function readCatalog(text = readFileSync(CATALOG, 'utf8')) {
  const out = new Map();
  const entry = /e\(\s*Msg::(\w+),\s*(?:Some\("[^"]*"\)|None),\s*\[((?:\s*"(?:[^"\\]|\\.)*",?)+)\s*\]\s*,?\s*\)/g;
  for (const m of text.matchAll(entry)) {
    const texts = [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((t) => unescapeRust(t[1]));
    if (texts.length !== 10) throw new Error(`${m[1]}: ${texts.length} texts`);
    out.set(m[1], Object.fromEntries(LOCALES.map((l, i) => [l, texts[i]])));
  }
  return out;
}

export function readMap(text) {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const [name, msg, extra] = l.split(/\s+/);
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !/^[A-Z]\w*$/.test(msg) || extra) throw new Error(`strings.map: ${l}`);
    return { name, msg };
  });
}

const names = (english) => [...english.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

/** `{seconds}` → `%1$s`, by the place of the name in the English text. */
export function numbered(text, order, mark) {
  return text.replace(/\{(\w+)\}/g, (_, n) => {
    const i = order.indexOf(n);
    if (i < 0) throw new Error(`placeholder {${n}} is not in the English text`);
    return `%${i + 1}$${mark}`;
  });
}

export function androidValue(text, formatted = true) {
  let s = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\n/g, '\\n');
  if (/^[@?]/.test(s)) s = `\\${s}`;
  // In a text that is formatted, a per cent sign that is not a placeholder of ours is a literal one.
  return formatted ? s.replace(/%(?!\d+\$s)/g, '%%') : s;
}

export function iosValue(text, formatted = true) {
  const s = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  return formatted ? s.replace(/%(?!\d+\$@)/g, '%%') : s;
}

export function render(catalog, map) {
  const files = new Map();
  for (const locale of LOCALES) {
    const android = ['<?xml version="1.0" encoding="utf-8"?>', '<!-- Written by native-mobile/tools/strings.mjs from the catalogue of ten languages. Do not edit. -->', '<resources>'];
    const ios = ['/* Written by native-mobile/tools/strings.mjs from the catalogue of ten languages. Do not edit. */'];
    for (const { name, msg } of map) {
      const texts = catalog.get(msg);
      if (!texts) throw new Error(`strings.map: ${msg} is not in the catalogue`);
      const order = names(texts.en);
      const plain = order.length === 0;
      android.push(`    <string name="${name}"${plain ? ' formatted="false"' : ''}>${androidValue(numbered(texts[locale], order, 's'), !plain)}</string>`);
      ios.push(`"${name}" = "${iosValue(numbered(texts[locale], order, '@'), !plain)}";`);
    }
    android.push('</resources>', '');
    ios.push('');
    files.set(join('native-mobile/android/app/src/main/res', ANDROID[locale], 'strings.xml'), android.join('\n'));
    files.set(join('native-mobile/ios/Bridge/Resources', `${IOS[locale]}.lproj`, 'Localizable.strings'), ios.join('\n'));
  }
  return files;
}

/** The `Msg` names from `first` to `last`, in the order of the catalogue's enum. */
export function msgRange(text, first, last) {
  const body = text.match(/pub enum Msg \{([\s\S]*?)\n\}/);
  if (!body) throw new Error('catalog.rs: no enum Msg');
  const all = [...body[1].matchAll(/^\s*([A-Z]\w*),/gm)].map((m) => m[1]);
  const [from, to] = [all.indexOf(first), all.indexOf(last)];
  if (from < 0 || to < from) throw new Error(`catalog.rs: ${first}..${last} not in order`);
  return all.slice(from, to + 1);
}

const rustText = (t) => `"${[...t].map((c) => (c === '"' || c === '\\' ? `\\${c}` : c === '\n' ? '\\n' : c)).join('')}"`;

/** Every line a game writes, English first in each row as its pattern, then the ten languages in catalogue order. */
export function renderHud(text = readFileSync(CATALOG, 'utf8')) {
  const catalog = readCatalog(text);
  const rows = msgRange(text, 'HudSpectating', 'HudTowerToppled').map((msg) => {
    const texts = catalog.get(msg);
    if (!texts) throw new Error(`catalog.rs: ${msg} has no texts`);
    return `    // ${msg}\n    [${LOCALES.map((l) => rustText(texts[l])).join(', ')}],`;
  });
  return [
    '// Written by native-mobile/tools/strings.mjs from prototypes/gpui-client/app/src/i18n/catalog.rs. Do not edit.',
    '// The lines the games write, in the order of the catalogue: tr, en, es, ru, ja, ko, zh, pt, de, fr.',
    '',
    '#[rustfmt::skip]',
    `pub(crate) const HUD: [[&str; 10]; ${rows.length}] = [`,
    ...rows,
    '];',
    '',
  ].join('\n');
}

/** The words that encrypted conversations on the phones write themselves, from the catalogue (the screens' own words are in strings.map). */
export const SEALED_WORDS = [
  'SealedKeysChanged', 'SealedUnreadable', 'SealedDeviceAdded', 'SealedDeviceRemoved', 'SealedNotOpen', 'SealedBlocked',
  'SealedCodeChanged', 'SealedNobodyReady', 'SealedNoSuchDevice', 'SealedNothingToShare', 'SealedStoreFailed', 'SealedNoKeys',
  'SealedBroken', 'SealedFileGone', 'SealedFileBad', 'SealedFilesFull', 'ServerUnreachable',
];
export function renderSealed(text = readFileSync(CATALOG, 'utf8')) {
  const catalog = readCatalog(text);
  const rows = SEALED_WORDS.map((msg) => {
    const texts = catalog.get(msg);
    if (!texts) throw new Error(`catalog.rs: ${msg} has no texts`);
    return `    [${LOCALES.map((l) => rustText(texts[l])).join(', ')}],`;
  });
  return [
    '// Written by native-mobile/tools/strings.mjs from prototypes/gpui-client/app/src/i18n/catalog.rs. Do not edit.',
    '// The words encrypted conversations write themselves, in the order of the catalogue: tr, en, es, ru, ja, ko, zh, pt, de, fr.',
    '',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub enum Word {',
    ...SEALED_WORDS.map((n) => `    ${n.replace(/^Sealed/, '')},`),
    '}',
    '',
    '#[rustfmt::skip]',
    `pub(crate) const WORDS: [[&str; 10]; ${rows.length}] = [`,
    ...rows,
    '];',
    '',
  ].join('\n');
}

function main() {
  const check = process.argv.includes('--check');
  const files = render(readCatalog(), readMap(readFileSync(join(here, '../strings.map'), 'utf8')));
  files.set('rust/bridge-play/src/hud_texts.rs', renderHud());
  files.set('rust/bridge-mobile/src/sealed/words.rs', renderSealed());
  const stale = [];
  for (const [rel, text] of files) {
    const path = join(repo, rel);
    const now = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (now === text) continue;
    if (check) { stale.push(rel); continue; }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  if (stale.length) {
    console.error(`Not as the catalogue says (run node native-mobile/tools/strings.mjs):\n${stale.join('\n')}`);
    process.exit(1);
  }
  console.log(`${files.size} files ${check ? 'checked' : 'written'}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
