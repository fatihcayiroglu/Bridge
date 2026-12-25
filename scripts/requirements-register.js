#!/usr/bin/env node
'use strict';
// Every sentence and every list entry of the directives 9 to 20 under a name of its own (docs/requirements/REGISTER.tsv).
//   node scripts/requirements-register.js            checks that none is missing, changed or used twice
//   node scripts/requirements-register.js --write    adds the missing ones as "unchecked"; what is there stays as it is
//   node scripts/requirements-register.js --count    how many are in which state
// Directive 8 is not in it: its requirements are the MR- rows of docs/MASTER-REQUIREMENTS-MATRIX.md.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIRECTIVES = path.join(ROOT, 'docs/MASTER-DIRECTIVES.md');
const MATRIX = path.join(ROOT, 'docs/MASTER-REQUIREMENTS-MATRIX.md');
const REGISTER = path.join(ROOT, 'docs/requirements/REGISTER.tsv');
const COLUMNS = ['id', 'section', 'requirement', 'state', 'group', 'code', 'tests', 'note'];
const STATES = ['unchecked', 'none', 'partial', 'implemented', 'tested', 'live', 'physical', 'reviewed', 'owner', 'blocked', 'accepted', 'superseded', 'rule', 'context'];

// The group of docs/MASTER-REQUIREMENTS-MATRIX.md that says what is accepted when, and what is open, for a section of directive 10.
const GROUPS = {
  3: 'MR-3D MR-3S', 4: 'MR-P7', 5: 'MR-P8', 6: 'MR-P9', 7: 'MR-P10', 8: 'MR-5O', 9: 'MR-5W', 10: 'MR-5P', 11: 'MR-5S', 12: 'MR-5K', 13: 'MR-5I', 14: 'MR-5V',
  15: 'MR-5A', 16: 'MR-5C', 17: 'MR-5H', 18: 'MR-5T', 19: 'MR-5N', 20: 'MR-5R', 21: 'MR-5M', 22: 'MR-5D', 23: 'MR-5B', 24: 'MR-5L', 25: 'MR-6A MR-6U', 26: 'MR-7', 27: 'MR-8',
  28: 'MR-9', 29: 'MR-P8 MR-P9', 30: 'MR-10E MR-10S', 31: 'MR-11M', 32: 'MR-11C', 33: 'MR-12', 34: 'MR-13', 35: 'MR-14A', 36: 'MR-P10 MR-15D', 37: 'MR-14L', 38: 'MR-14T',
  39: 'MR-14I', 40: 'MR-15D', 41: 'MR-15C', 42: 'MR-15B', 43: 'MR-14R', 44: 'MR-14R', 45: 'MR-14R', 46: 'MR-14R',
};

// The same for directive 11: it is about how Bridge looks (native screens, Appearance Studio), what that may cost and who can use it.
const LOOKS = { 9: 'MR-6A', 11: 'MR-3D MR-8', 12: 'MR-13', 13: 'MR-6U MR-14R' };
// And for directive 12: the same quality in every module, calls and the Control Center.
const EVERYWHERE = { 3: 'MR-6U MR-7', 4: 'MR-6U MR-7', 5: 'MR-6U MR-P8', 6: 'MR-9', 7: 'MR-6U MR-14R', 8: 'MR-3D MR-8', 9: 'MR-13', 10: 'MR-6U MR-14R' };
// And for directive 13: voice, video and screen sharing.
const MEDIA = { 7: 'MR-P8 MR-9', 10: 'MR-P8 MR-6A', 11: 'MR-P8 MR-3D MR-8', 13: 'MR-P8 MR-14R' };
// And for directive 14, which goes further with the same.
const FURTHER = { 6: 'MR-P8 MR-9', 8: 'MR-P8 MR-13', 9: 'MR-P8 MR-8', 10: 'MR-P8 MR-14R' };
// And for directive 15: choosing what to share, and everything around it.
const CAPTURE_GROUPS = { 8: 'MR-P8 MR-9', 10: 'MR-P8 MR-13', 12: 'MR-P8 MR-8', 13: 'MR-14R', 14: 'MR-14R' };
// And for directive 16: the same, down to the details.
const POLISH = { 9: 'MR-P8 MR-9', 10: 'MR-P8 MR-8', 11: 'MR-14R' };
// And for directive 17: up to 8K, and the windows around it.
const LARGE = { 8: 'MR-P8 MR-9', 9: 'MR-P8 MR-8', 10: 'MR-14R' };
// And for directive 18: the window for choosing, once more.
const CHOOSING = { 7: 'MR-P8 MR-13 MR-9', 8: 'MR-14R' };
// And for directive 19: the hardware, the sound and the measurements.
const OPTIMAL = { 5: 'MR-P8 MR-6U', 6: 'MR-P8 MR-13', 8: 'MR-P8 MR-9', 9: 'MR-14R', 10: 'MR-14R' };
// And for directive 20: what was left of the window, then the engine.
const ENGINE = { 1: 'MR-P8 MR-6U', 3: 'MR-14R' };
const PLACES = { 10: [GROUPS, ''], 11: [LOOKS, 'MR-6U MR-6A'], 12: [EVERYWHERE, 'MR-6U'], 13: [MEDIA, 'MR-P8'], 14: [FURTHER, 'MR-P8'], 15: [CAPTURE_GROUPS, 'MR-P8'], 16: [POLISH, 'MR-P8'], 17: [LARGE, 'MR-P8'], 18: [CHOOSING, 'MR-P8 MR-6U'], 19: [OPTIMAL, 'MR-P8'], 20: [ENGINE, 'MR-P8'] };
const groupOf = (one) => { const [groups, otherwise] = PLACES[one.number] || [{}, '']; return groups[one.at] || otherwise; };

/** The requirements of a directive in their order: `[{ id, section, text, entry }]`. */
function requirements(markdown, number) {
  const start = markdown.indexOf(`\n## ${number}. `);
  if (start < 0) throw new Error(`Directive ${number} is not in the document`);
  const end = markdown.indexOf('\n## ', start + 5);
  const lines = markdown.slice(start, end < 0 ? undefined : end).split('\n').filter((line) => line.startsWith('>')).map((line) => line.replace(/^> ?/, '').trim());
  const out = [];
  let section = 0;
  let title = '';
  let list = '';
  let place = 0;
  for (const line of lines) {
    const heading = /^(\d{1,2})\. (\p{Lu}[^.]*)$/u.exec(line);
    if (heading && Number(heading[1]) === section + 1) { section += 1; title = heading[2]; list = ''; place = 0; continue; }
    if (!line || section === 0) continue;
    const entry = /^(?:\*|\d+\.) (.+)$/.exec(line);
    if (!entry && / Mode$/.test(line)) { list = line; continue; }
    if (!entry && line.endsWith(':')) { list = line.slice(0, -1); continue; }
    if (!entry) list = '';
    place += 1;
    out.push({ id: `D${number}-${String(section).padStart(2, '0')}-${String(place).padStart(2, '0')}`, number, at: section, section: list && entry ? `${title} / ${list}` : title, text: entry ? entry[1] : line });
  }
  return out;
}

const plain = (text) => text.toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();
/** The MR- rows with exactly these words. Alike is not the same: those stay apart. */
function sameWords(matrix) {
  const found = new Map();
  for (const [, id, text] of matrix.matchAll(/^- \*\*(MR-[A-Z0-9]+-\d+)\*\* (.+)$/gm)) {
    const key = plain(text.split(' — ')[0]);
    found.set(key, [...(found.get(key) || []), id]);
  }
  return found;
}

function read(file = REGISTER) {
  if (!fs.existsSync(file)) return [];
  const [head, ...rows] = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  if (head !== COLUMNS.join('\t')) throw new Error('The columns of the register are not the known ones');
  return rows.map((row) => { const cells = row.split('\t'); return Object.fromEntries(COLUMNS.map((name, i) => [name, cells[i] ?? ''])); });
}
const wanted = () => { const text = fs.readFileSync(DIRECTIVES, 'utf8'); return [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].flatMap((n) => requirements(text, n)); };

function write() {
  const there = new Map(read().map((row) => [row.id, row]));
  const same = sameWords(fs.readFileSync(MATRIX, 'utf8'));
  const rows = wanted().map((one) => there.get(one.id) || {
    id: one.id, section: one.section, requirement: one.text, state: 'unchecked',
    group: (same.get(plain(one.text)) || [groupOf(one)]).join(' '), code: '', tests: '', note: '',
  });
  fs.mkdirSync(path.dirname(REGISTER), { recursive: true });
  fs.writeFileSync(REGISTER, `${[COLUMNS, ...rows.map((row) => COLUMNS.map((name) => row[name]))].map((cells) => cells.join('\t')).join('\n')}\n`);
  return rows.length;
}

/** What is wrong with the register; empty when nothing is. */
function problems() {
  const out = [];
  const rows = read();
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (byId.size !== rows.length) out.push('an id is used twice');
  const expected = wanted();
  for (const one of expected) {
    const row = byId.get(one.id);
    if (!row) out.push(`${one.id} is missing: ${one.text}`);
    else if (row.requirement !== one.text) out.push(`${one.id} does not say what the directive says`);
  }
  const known = new Set(expected.map((one) => one.id));
  const matrix = fs.readFileSync(MATRIX, 'utf8');
  for (const row of rows) {
    if (!known.has(row.id)) out.push(`${row.id} is in no directive`);
    if (!STATES.includes(row.state)) out.push(`${row.id}: unknown state ${row.state}`);
    for (const group of row.group.split(' ').filter(Boolean)) if (!matrix.includes(group)) out.push(`${row.id}: ${group} is not in the matrix`);
    const files = [...row.code.split(' '), ...row.tests.split(' ')].filter(Boolean);
    for (const file of files) if (!fs.existsSync(path.join(ROOT, file))) out.push(`${row.id}: ${file} does not exist`);
    if (['implemented', 'tested', 'live', 'physical', 'reviewed', 'accepted'].includes(row.state) && !row.code) out.push(`${row.id}: ${row.state} without code`);
    if (['tested', 'live'].includes(row.state) && !row.tests) out.push(`${row.id}: ${row.state} without a test`);
    if (['partial', 'owner', 'blocked', 'superseded', 'physical', 'reviewed', 'accepted'].includes(row.state) && !row.note) out.push(`${row.id}: ${row.state} without saying what is open or where that is written`);
  }
  return out;
}

function count() {
  const by = new Map();
  for (const row of read()) by.set(row.state, (by.get(row.state) || 0) + 1);
  return STATES.filter((state) => by.has(state)).map((state) => `${state} ${by.get(state)}`).join(', ');
}

module.exports = { COLUMNS, STATES, REGISTER, count, problems, read, requirements };

if (require.main === module) {
  if (process.argv.includes('--write')) console.log(`${write()} requirements`);
  const wrong = problems();
  for (const one of wrong) console.error(one);
  console.log(count());
  process.exitCode = wrong.length ? 1 : 0;
}
