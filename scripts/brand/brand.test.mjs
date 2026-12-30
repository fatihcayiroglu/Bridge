// scripts/brand/brand.test.mjs — the brand kit holds together (docs/BRAND.md).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VARIANTS = ['bridge-mark.svg', 'bridge-mark-light.svg', 'bridge-mark-dark.svg', 'bridge-mark-mono.svg'];

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const strokes = (svg) => [...svg.matchAll(/stroke="(#[0-9a-fA-F]{6})"/g)].map((m) => m[1]);

test('every variant is the same drawing: the same four paths', () => {
  const paths = (svg) => [...svg.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
  const reference = paths(read('client/brand/bridge-mark.svg'));
  assert.equal(reference.length, 4);
  for (const file of VARIANTS) assert.deepEqual(paths(read(`client/brand/${file}`)), reference, file);
});

test('the full-colour mark carries the brand gradient, and the monochrome one only currentColor', () => {
  const full = read('client/brand/bridge-mark.svg');
  assert.match(full, /stop-color="#3b8fef"/);
  assert.match(full, /stop-color="#f5a623"/);
  const mono = read('client/brand/bridge-mark-mono.svg');
  assert.match(mono, /stroke="currentColor"/);
  assert.doesNotMatch(mono, /#[0-9a-fA-F]{3,8}"/);
});

test('the light and dark marks keep at least 3:1 against their backgrounds', () => {
  for (const color of strokes(read('client/brand/bridge-mark-light.svg'))) assert.ok(contrast(color, '#ffffff') >= 3, `${color} on white`);
  for (const color of strokes(read('client/brand/bridge-mark-dark.svg'))) assert.ok(contrast(color, '#0c0e1a') >= 3, `${color} on the dark background`);
});

test('the marks are the ones the platforms use', () => {
  assert.equal(read('electron/assets/icon.svg').match(/<path d="[^"]+"/g).join(), read('client/brand/bridge-mark.svg').match(/<path d="[^"]+"/g).join());
  const manifest = JSON.parse(read('client/manifest.json'));
  assert.deepEqual(manifest.icons.map((i) => i.src), ['/brand/bridge-mark.svg', '/brand/bridge-mark-mono.svg']);
  assert.ok(!JSON.stringify(manifest.icons).includes('🌉'), 'no emoji in the icon');
  assert.match(read('client/index.html'), /rel="icon" type="image\/svg\+xml" href="\/brand\/bridge-mark.svg"/);
  const android = read('native-mobile/android/app/src/main/res/drawable/ic_launcher_foreground.xml');
  for (const d of ['M34,164 L80,72 Q128,190 176,72 L222,164', 'M80,64 V196 M176,64 V196', 'M28,168 H228']) assert.ok(android.includes(d), d);
  const background = read('native-mobile/android/app/src/main/res/drawable/ic_launcher_background.xml');
  assert.match(background, /#3B8FEF/);
  assert.match(background, /#F5A623/);
  assert.match(read('native-mobile/android/app/src/main/res/mipmap-anydpi/ic_launcher.xml'), /<monochrome /);
  const ios = JSON.parse(read('native-mobile/ios/Bridge/Resources/Assets.xcassets/AppIcon.appiconset/Contents.json'));
  assert.deepEqual(ios.images.map((i) => i.appearances?.[0]?.value ?? 'any'), ['any', 'dark', 'tinted']);
  assert.match(read('native-mobile/ios/project.yml'), /ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon/);
});

test("none of Discord's purples in the icons and the Android resources", () => {
  const forbidden = /#5865f2|#7289da|#4752c4/i;
  for (const file of [...VARIANTS.map((v) => `client/brand/${v}`), 'electron/assets/icon.svg', 'client/manifest.json',
    'native-mobile/android/app/src/main/res/values/app.xml', 'native-mobile/android/app/src/main/res/drawable/ic_launcher_background.xml']) {
    assert.doesNotMatch(read(file), forbidden, file);
  }
});
