#!/usr/bin/env node
// The colours of the native phones, from the one table of themes (prototypes/gpui-client/app/src/theme.rs, ADR-0018):
//   node native-mobile/tools/colours.mjs           writes Palette.kt (Android) and Palette.swift (iOS)
//   node native-mobile/tools/colours.mjs --check   fails when what is written differs from the table
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const THEME = join(repo, 'prototypes/gpui-client/app/src/theme.rs');
// The order of `each([...])` in theme.rs.
const THEMES = ['Dark', 'Light', 'Amoled', 'Aurora', 'Midnight', 'Contrast', 'Minimal', 'Glass', 'Classic'];
// Those a phone offers: the six themes of the directives (system is Light or Dark).
export const PHONE_THEMES = ['Light', 'Dark', 'Midnight', 'Aurora', 'Amoled', 'Contrast'];
// What a phone paints, by the names of theme.rs.
export const PAINTS = ['ground', 'panel', 'raised', 'field', 'line', 'edge', 'text', 'strong', 'muted', 'bad', 'good', 'warn',
  'chosen', 'marked', 'chosenEdge', 'mention', 'live', 'badge', 'onBadge', 'bubble', 'ownBubble'];
const PART = { Chosen: 0, Marked: 1, Edge: 2, Word: 3 };

const hex = (n) => `0x${n.toString(16).padStart(6, '0')}`;

export function readTable(text = readFileSync(THEME, 'utf8')) {
  const accents = [...text.matchAll(/\(0x([0-9a-f]{6}),\s*0x([0-9a-f]{6})\)/gi)].slice(0, 4)
    .map((m) => [parseInt(m[1], 16), parseInt(m[2], 16)]);
  if (accents.length !== 4) throw new Error('theme.rs: the first accent has not four parts');
  const sources = new Map();
  for (const m of text.matchAll(/^\s*[A-Z_]+ "(\w+)" = (.+);$/gm)) sources.set(m[1], m[2].trim());
  const colour = (name, theme, seen = 0) => {
    if (seen > 10) throw new Error(`theme.rs: ${name} refers in a circle`);
    const source = sources.get(name);
    if (!source) throw new Error(`theme.rs has no paint "${name}"`);
    let m;
    if ((m = source.match(/^each\(\[(.+)\]\)$/))) {
      const all = m[1].split(',').map((v) => parseInt(v.trim(), 16));
      if (all.length !== THEMES.length) throw new Error(`theme.rs: ${name} has ${all.length} themes`);
      return all[THEMES.indexOf(theme)];
    }
    if ((m = source.match(/^both\((0x[0-9a-f]{6}),\s*(0x[0-9a-f]{6})\)$/i))) return parseInt(theme === 'Light' ? m[2] : m[1], 16);
    if ((m = source.match(/^Source::Accent\(Part::(\w+)\)$/))) return accents[PART[m[1]]][theme === 'Light' ? 1 : 0];
    if ((m = source.match(/^Source::Same\((\w+)\)$/))) {
      const key = text.match(new RegExp(`^\\s*${m[1]} "(\\w+)"`, 'm'));
      return colour(key[1], theme, seen + 1);
    }
    throw new Error(`theme.rs: ${name} = ${source} is not understood`);
  };
  return Object.fromEntries(PHONE_THEMES.map((t) => [t, Object.fromEntries(PAINTS.map((p) => [p, colour(p, t)]))]));
}

export function kotlin(table) {
  const lines = ['// Written by native-mobile/tools/colours.mjs from prototypes/gpui-client/app/src/theme.rs. Do not edit.',
    'package com.bridge.mobile.app', '', 'import androidx.compose.ui.graphics.Color', '',
    'data class Palette(', ...PAINTS.map((p) => `    val ${p}: Color,`), ') {', '    companion object {'];
  for (const [theme, paints] of Object.entries(table)) {
    lines.push(`        val ${theme} = Palette(`, ...PAINTS.map((p) => `            ${p} = Color(0xFF${hex(paints[p]).slice(2).toUpperCase()}),`), '        )');
  }
  lines.push('    }', '}', '');
  return lines.join('\n');
}

export function swift(table) {
  const lines = ['// Written by native-mobile/tools/colours.mjs from prototypes/gpui-client/app/src/theme.rs. Do not edit.',
    'import SwiftUI', '', 'struct Palette: Equatable {', ...PAINTS.map((p) => `    let ${p}: Color`), ''];
  for (const [theme, paints] of Object.entries(table)) {
    const name = theme[0].toLowerCase() + theme.slice(1);
    lines.push(`    static let ${name} = Palette(`, PAINTS.map((p) => `        ${p}: Color(rgb: ${hex(paints[p])})`).join(',\n'), '    )');
  }
  lines.push('}', '', 'extension Color {', '    init(rgb: UInt32) {',
    '        self.init(red: Double((rgb >> 16) & 0xff) / 255, green: Double((rgb >> 8) & 0xff) / 255, blue: Double(rgb & 0xff) / 255)',
    '    }', '}', '');
  return lines.join('\n');
}

function main() {
  const check = process.argv.includes('--check');
  const table = readTable();
  const files = new Map([
    ['native-mobile/android/app/src/main/java/com/bridge/mobile/app/Palette.kt', kotlin(table)],
    ['native-mobile/ios/Bridge/Sources/Palette.swift', swift(table)],
  ]);
  const stale = [];
  for (const [rel, text] of files) {
    const path = join(repo, rel);
    if (existsSync(path) && readFileSync(path, 'utf8') === text) continue;
    if (check) { stale.push(rel); continue; }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  if (stale.length) {
    console.error(`Not as theme.rs says (run node native-mobile/tools/colours.mjs):\n${stale.join('\n')}`);
    process.exit(1);
  }
  console.log(`${files.size} files ${check ? 'checked' : 'written'}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
