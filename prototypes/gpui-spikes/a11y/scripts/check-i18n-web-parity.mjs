// Checks the GPUI client's message catalogue (prototypes/gpui-client/app/src/i18n/catalog.rs) against the web
// client's locale tables (client/js/core/i18n/<locale>.ts), workstream G4.
//   node prototypes/gpui-spikes/a11y/scripts/check-i18n-web-parity.mjs            -> exit 0 only if every entry
//        with a web key equals the web text in all ten locales, and every web key exists.
//   ... --print <web_key>                                                         -> print a web key's ten texts.
// Output names keys and locales only. Message content is not involved (the catalogue holds UI strings only).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'];

function unquote(raw, quote) {
  // The web tables and catalog.rs use only simple escapes (\" \' \\ \n \u{..} / \uXXXX).
  return raw
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\n/g, '\n')
    .replace(new RegExp('\\\\' + (quote === "'" ? "'" : '"'), 'g'), quote)
    .replace(/\\\\/g, '\\');
}

function webTable(loc) {
  const src = readFileSync(resolve(repo, `client/js/core/i18n/${loc}.ts`), 'utf8');
  const table = new Map();
  // Some lines hold several entries.
  const re = /(?<=^\s*|,\s*)(["'])([A-Za-z0-9_.]+)\1\s*:\s*(["'])((?:\\.|(?!\3).)*)\3(?=\s*(?:,|$|\/\/))/gm;
  for (const m of src.matchAll(re)) table.set(m[2], unquote(m[4], m[3]));
  return table;
}

function catalog() {
  const src = readFileSync(resolve(repo, 'prototypes/gpui-client/app/src/i18n/catalog.rs'), 'utf8');
  const declaration = src.match(/^pub static CATALOG:\s*\[Entry;\s*(\d+)\]\s*=\s*\[([\s\S]*?)^\];/m);
  if (!declaration) throw new Error('Cannot read the Rust CATALOG declaration');
  const [, declaredCount, body] = declaration;
  const entries = [];
  // rustfmt breaks entries over several lines and then adds trailing commas.
  const re = /e\(\s*Msg::(\w+),\s*(None|Some\(\s*"([^"]+)",?\s*\)),\s*\[([\s\S]*?)\],?\s*\),/g;
  for (const m of body.matchAll(re)) {
    const texts = [...m[4].matchAll(/"((?:\\.|[^"\\])*)"/g)].map((s) => unquote(s[1], '"'));
    entries.push({ msg: m[1], web: m[3] ?? null, texts });
  }
  if (entries.length !== Number(declaredCount) || new Set(entries.map((entry) => entry.msg)).size !== entries.length) {
    throw new Error(`Cannot verify the entire Rust CATALOG: parsed ${entries.length} of ${declaredCount} declared entries or found duplicate messages`);
  }
  return entries;
}

const tables = Object.fromEntries(LOCALES.map((l) => [l, webTable(l)]));
const printAt = process.argv.indexOf('--print');
if (printAt > 0) {
  const key = process.argv[printAt + 1];
  console.log(JSON.stringify(LOCALES.map((l) => tables[l].get(key) ?? null)));
  process.exit(0);
}

const entries = catalog();
let failures = 0;
let checked = 0;
for (const e of entries) {
  if (e.texts.length !== 10) {
    console.log(`FAIL ${e.msg}: ${e.texts.length} texts (want 10)`);
    failures++;
    continue;
  }
  if (!e.web) continue;
  for (const [i, loc] of LOCALES.entries()) {
    const web = tables[loc].get(e.web);
    checked++;
    if (web === undefined) {
      console.log(`FAIL ${e.msg}: web key ${e.web} missing in ${loc}.ts`);
      failures++;
    } else if (web !== e.texts[i]) {
      console.log(`FAIL ${e.msg} [${loc}] web ${e.web}: catalogue ${JSON.stringify(e.texts[i])} != web ${JSON.stringify(web)}`);
      failures++;
    }
  }
}
const withWeb = entries.filter((e) => e.web).length;
console.log(`entries=${entries.length} with_web_key=${withWeb} gpui_only=${entries.length - withWeb} texts_compared=${checked} failures=${failures}`);
process.exit(failures === 0 && entries.length > 0 ? 0 : 1);
