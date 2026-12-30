#!/usr/bin/env node
// scripts/brand/render-icons.mjs — makes the raster app icons from the vector marks of client/brand (docs/BRAND.md).
//
//   node scripts/brand/render-icons.mjs          writes them
//   node scripts/brand/render-icons.mjs --check  says whether they are as the marks would make them now
//
// iOS (one 1024 px icon, with its dark and tinted appearances), the desktop shell and Electron. Android and the web
// draw the vector marks themselves.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');
const mark = (name) => fs.readFileSync(path.join(ROOT, 'client/brand', name));
const IOS = path.join(ROOT, 'native-mobile/ios/Bridge/Resources/Assets.xcassets');

/** The mark for tinted icons: the monochrome one in white, as the system tints by lightness. */
const tinted = () => Buffer.from(mark('bridge-mark-mono.svg').toString('utf8').replace('stroke="currentColor"', 'stroke="#ffffff"'));

export const ICONS = [
  // Opaque: iOS refuses an app icon with transparency.
  { file: path.join(IOS, 'AppIcon.appiconset/AppIcon.png'), svg: () => mark('bridge-mark.svg'), size: 1024, flatten: '#3b8fef', tile: false },
  { file: path.join(IOS, 'AppIcon.appiconset/AppIcon-Dark.png'), svg: () => mark('bridge-mark-dark.svg'), size: 1024 },
  { file: path.join(IOS, 'AppIcon.appiconset/AppIcon-Tinted.png'), svg: tinted, size: 1024 },
  { file: path.join(ROOT, 'electron/assets/icon.png'), svg: () => mark('bridge-mark.svg'), size: 512 },
  { file: path.join(ROOT, 'prototypes/gpui-client/shell/assets/icon.png'), svg: () => mark('bridge-mark.svg'), size: 512 },
];

const APPICON = {
  images: [
    { filename: 'AppIcon.png', idiom: 'universal', platform: 'ios', size: '1024x1024' },
    { appearances: [{ appearance: 'luminosity', value: 'dark' }], filename: 'AppIcon-Dark.png', idiom: 'universal', platform: 'ios', size: '1024x1024' },
    { appearances: [{ appearance: 'luminosity', value: 'tinted' }], filename: 'AppIcon-Tinted.png', idiom: 'universal', platform: 'ios', size: '1024x1024' },
  ],
  info: { author: 'xcode', version: 1 },
};
const CATALOG = { info: { author: 'xcode', version: 1 } };

export async function render(icon) {
  // The full-colour mark has rounded corners in its own drawing; iOS rounds the icon itself, so the tile fills it.
  let svg = icon.svg();
  if (icon.flatten) svg = Buffer.from(svg.toString('utf8').replace('x="8" y="8" width="240" height="240" rx="54"', 'x="0" y="0" width="256" height="256" rx="0"'));
  let image = sharp(svg, { density: Math.ceil((72 * icon.size) / 256) }).resize(icon.size, icon.size);
  if (icon.flatten) image = image.flatten({ background: icon.flatten });
  return image.png({ compressionLevel: 9 }).toBuffer();
}

async function samePixels(file, png) {
  const [a, b] = await Promise.all([sharp(file).raw().toBuffer({ resolveWithObject: true }), sharp(png).raw().toBuffer({ resolveWithObject: true })]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height || a.info.channels !== b.info.channels) return false;
  let worst = 0;
  for (let i = 0; i < a.data.length; i++) worst = Math.max(worst, Math.abs(a.data[i] - b.data[i]));
  return worst <= 2;
}

async function main() {
  const check = process.argv.includes('--check');
  const stale = [];
  for (const icon of ICONS) {
    const png = await render(icon);
    if (check) {
      // Compared by pixels, not bytes: another build of libvips may compress the same picture differently.
      const same = fs.existsSync(icon.file) && await samePixels(icon.file, png);
      if (!same) stale.push(path.relative(ROOT, icon.file));
      continue;
    }
    fs.mkdirSync(path.dirname(icon.file), { recursive: true });
    fs.writeFileSync(icon.file, png);
  }
  const contents = [[path.join(IOS, 'AppIcon.appiconset/Contents.json'), APPICON], [path.join(IOS, 'Contents.json'), CATALOG]];
  for (const [file, json] of contents) {
    const text = `${JSON.stringify(json, null, 2)}\n`;
    if (check) { if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) stale.push(path.relative(ROOT, file)); continue; }
    fs.writeFileSync(file, text);
  }
  if (check && stale.length) { console.error(`out of date: ${stale.join(', ')} (node scripts/brand/render-icons.mjs)`); process.exit(1); }
  console.log(check ? 'app icons are up to date' : `wrote ${ICONS.length} icons`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
