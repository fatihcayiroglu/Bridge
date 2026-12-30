#!/usr/bin/env node
// scripts/acceptance/platform-matrix.mjs — check the cross-platform acceptance matrix and write its table
// (directive 45: compilation alone is not parity; physical devices where needed; gaps recorded, not hidden).
//
//   node scripts/acceptance/platform-matrix.mjs --check     the matrix is sound and the table is current
//   node scripts/acceptance/platform-matrix.mjs --write     rewrite docs/acceptance/PLATFORM-MATRIX.md
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MATRIX = path.join(ROOT, 'docs/acceptance/platform-matrix.json');
const TABLE = path.join(ROOT, 'docs/acceptance/PLATFORM-MATRIX.md');
export const STATES = ['automated', 'partial', 'builds', 'physical', 'gap', 'n/a'];
const WITH_EVIDENCE = new Set(['automated', 'partial', 'builds']);

export function problems(matrix, { root = ROOT, exists = (p) => existsSync(path.join(root, p)), workflow = (f) => readFileSync(path.join(root, '.github/workflows', f), 'utf8') } = {}) {
  const out = [];
  const { platforms, evidence, capabilities } = matrix;
  for (const [id, e] of Object.entries(evidence)) {
    if (!['runs', 'builds'].includes(e.kind)) out.push(`evidence ${id}: kind must be runs or builds`);
    let text = '';
    try { text = workflow(e.workflow); } catch { out.push(`evidence ${id}: workflow ${e.workflow} does not exist`); }
    for (const job of e.jobs ?? []) if (text && !new RegExp(`^  ${job.replace(/[-]/g, '\\-')}:\\s*$`, 'm').test(text)) out.push(`evidence ${id}: job ${job} is not in ${e.workflow}`);
    if (!e.jobs?.length) out.push(`evidence ${id}: no job`);
    for (const t of e.tests ?? []) if (!exists(t)) out.push(`evidence ${id}: ${t} does not exist`);
    if (e.kind === 'runs' && !e.tests?.length) out.push(`evidence ${id}: something that runs needs the tests that run`);
    for (const p of e.platforms ?? []) if (!platforms.includes(p)) out.push(`evidence ${id}: unknown platform ${p}`);
  }
  for (const [cap, row] of Object.entries(capabilities)) {
    for (const p of platforms) {
      const cell = row[p];
      const where = `${cap} / ${p}`;
      if (!cell) { out.push(`${where}: no cell`); continue; }
      if (!STATES.includes(cell.state)) { out.push(`${where}: unknown state ${cell.state}`); continue; }
      const cited = (cell.evidence ?? []).map((id) => [id, evidence[id]]);
      for (const [id, e] of cited) {
        if (!e) out.push(`${where}: unknown evidence ${id}`);
        else if (!e.platforms.includes(p)) out.push(`${where}: ${id} does not cover ${p}`);
      }
      if (WITH_EVIDENCE.has(cell.state) && cited.length === 0) out.push(`${where}: ${cell.state} without evidence`);
      if (!WITH_EVIDENCE.has(cell.state) && cited.length > 0) out.push(`${where}: ${cell.state} cites evidence`);
      if (!WITH_EVIDENCE.has(cell.state) && !cell.note) out.push(`${where}: ${cell.state} needs a note saying why`);
      if (cell.state === 'partial' && !cell.note) out.push(`${where}: partial needs a note saying what is missing`);
      // Rule 35: a build proves it compiles, not that it works.
      if (cell.state === 'automated' && !cited.some(([, e]) => e?.kind === 'runs')) out.push(`${where}: automated rests only on builds`);
    }
    for (const p of Object.keys(row)) if (!platforms.includes(p)) out.push(`${cap}: unknown platform ${p}`);
  }
  return out;
}

const MARK = { automated: '✅', partial: '◐', builds: '🔨', physical: '📱', gap: '⬜', 'n/a': '—' };

export function table(matrix) {
  const { platforms, capabilities, evidence } = matrix;
  const lines = [
    '# Cross-platform acceptance matrix',
    '',
    'Generated from `docs/acceptance/platform-matrix.json` by `scripts/acceptance/platform-matrix.mjs --write`; do not edit by hand.',
    '',
    '✅ automated in CI · ◐ partly · 🔨 built only (does not count as working) · 📱 needs a real device or a person · ⬜ could be automated, not yet · — not applicable',
    '',
    `| Capability | ${platforms.join(' | ')} |`,
    `|---|${platforms.map(() => ':-:').join('|')}|`,
  ];
  for (const [cap, row] of Object.entries(capabilities)) lines.push(`| ${cap.replace(/_/g, ' ')} | ${platforms.map((p) => MARK[row[p].state]).join(' | ')} |`);
  const counts = {};
  for (const row of Object.values(capabilities)) for (const p of platforms) counts[row[p].state] = (counts[row[p].state] ?? 0) + 1;
  lines.push('', `Cells: ${STATES.map((s) => `${s} ${counts[s] ?? 0}`).join(', ')}.`, '', '## Hardware-dependent gaps', '');
  for (const [cap, row] of Object.entries(capabilities)) {
    const physical = platforms.filter((p) => row[p].state === 'physical');
    if (physical.length) lines.push(`- **${cap.replace(/_/g, ' ')}:** ${physical.join(', ')}. ${row[physical[0]].note}`);
  }
  lines.push('', '## Could be automated next', '');
  for (const [cap, row] of Object.entries(capabilities)) for (const p of platforms) if (row[p].state === 'gap') lines.push(`- ${cap.replace(/_/g, ' ')} / ${p}: ${row[p].note}`);
  lines.push('', '## Evidence', '', '| Id | Workflow / job | Shows |', '|---|---|---|');
  for (const [id, e] of Object.entries(evidence)) lines.push(`| ${id} | ${e.workflow} / ${e.jobs.join(', ')} | ${e.kind === 'builds' ? '(built only) ' : ''}${e.what} |`);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const matrix = JSON.parse(readFileSync(MATRIX, 'utf8'));
  const found = problems(matrix);
  for (const p of found) console.error(`✗ ${p}`);
  if (found.length) process.exit(1);
  const text = table(matrix);
  if (process.argv.includes('--write')) { writeFileSync(TABLE, text); console.log(`wrote ${path.relative(ROOT, TABLE)}`); }
  else if (!existsSync(TABLE) || readFileSync(TABLE, 'utf8') !== text) { console.error('✗ docs/acceptance/PLATFORM-MATRIX.md is not current: run with --write'); process.exit(1); }
  else console.log(`✅ platform matrix: ${Object.keys(matrix.capabilities).length} capabilities × ${matrix.platforms.length} platforms, every cell accounted for.`);
}
