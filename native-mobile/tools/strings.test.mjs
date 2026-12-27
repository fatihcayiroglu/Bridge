// node --test native-mobile/tools/strings.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCatalog, readMap, render, numbered, androidValue, iosValue } from './strings.mjs';

const entry = (name, texts) => `    e(\n        Msg::${name},\n        None,\n        [\n${texts.map((t) => `            "${t}",\n`).join('')}        ],\n    ),\n`;
const ten = (en, other = en) => [other, en, other, other, other, other, other, other, other, other];

test('placeholders are numbered by the English order, whatever the order of a language', () => {
  assert.equal(numbered('{b} then {a}', ['a', 'b'], 's'), '%2$s then %1$s');
  assert.throws(() => numbered('{c}', ['a'], 's'), /not in the English/);
});

test('what Android and iOS would read otherwise is escaped', () => {
  assert.equal(androidValue(`It's <b> & "q"`, false), `It\\'s &lt;b&gt; &amp; \\"q\\"`);
  assert.equal(androidValue('@home', false), '\\@home');
  assert.equal(androidValue('50% of %1$s', true), '50%% of %1$s');
  assert.equal(androidValue('50%', false), '50%');
  assert.equal(iosValue('say "hi"\\n', false), 'say \\"hi\\"\\\\n');
  assert.equal(iosValue('100% %1$@', true), '100%% %1$@');
});

test('every language of the catalogue becomes a file on both platforms', () => {
  const catalog = readCatalog(entry('Hi', ten('Hello {name}', 'Merhaba {name}')) + entry('Go', ten('Go')));
  const files = render(catalog, readMap('greet Hi\n# a note\ngo Go\n'));
  assert.equal(files.size, 20);
  const tr = files.get('native-mobile/android/app/src/main/res/values-tr/strings.xml');
  assert.match(tr, /<string name="greet">Merhaba %1\$s<\/string>/);
  assert.match(tr, /<string name="go" formatted="false">Go<\/string>/);
  const zh = files.get('native-mobile/ios/Bridge/Resources/zh-Hans.lproj/Localizable.strings');
  assert.match(zh, /"greet" = "Merhaba %1\$@";/);
});

test('a text missing from the catalogue, or a bad line, stops the build', () => {
  assert.throws(() => render(new Map(), readMap('x Nope')), /not in the catalogue/);
  assert.throws(() => readMap('Bad-Name Msg'), /strings.map/);
  assert.throws(() => readCatalog(entry('Short', ['a', 'b'])).size, /2 texts/);
});

test('the real catalogue has every text the phones ask for', async () => {
  const { readFileSync } = await import('node:fs');
  const map = readMap(readFileSync(new URL('../strings.map', import.meta.url), 'utf8'));
  const files = render(readCatalog(), map);
  assert.equal(files.size, 20);
  assert.ok(map.length > 50);
});
