#!/usr/bin/env node
// scripts/release/stage-gate.mjs — may a release stage be entered or left? (directive 44: explicit entry and exit
// criteria for every release stage; no release published and nobody recruited without the owner.)
//
//   node scripts/release/stage-gate.mjs validate
//   node scripts/release/stage-gate.mjs enter alpha --evidence evidence.json [--now 2027-01-10]
//   node scripts/release/stage-gate.mjs exit alpha --evidence evidence.json
//
// The evidence file is written by people, never guessed: which workflows ran on which commit, when each stage
// started, which stages exited, open blockers, the owner's decisions ({ by, at }) and records (a link or a note).
// A criterion without evidence is not met. The answer is a list, and exit code 0 only when every criterion holds.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CHECKS = ['required_workflows_green', 'register_valid', 'no_open_blockers', 'previous_stage_exited', 'min_days_in_stage', 'security_txt', 'changelog_has_version'];
const DAY = 86_400_000;

export function loadStages(file = path.join(ROOT, 'docs/release/stages.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).stages;
}

/** Problems with the stage definitions themselves; empty when they are sound. */
export function validate(stages) {
  const problems = [];
  const ids = new Set();
  stages.forEach((stage, index) => {
    if (ids.has(stage.id)) problems.push(`${stage.id}: stage defined twice`);
    ids.add(stage.id);
    for (const side of ['entry', 'exit']) {
      const list = stage[side];
      if (!Array.isArray(list) || list.length === 0) { problems.push(`${stage.id}: no ${side} criteria`); continue; }
      const seen = new Set();
      for (const c of list) {
        if (!c.id || !c.text) problems.push(`${stage.id}.${side}: a criterion without id or text`);
        if (seen.has(c.id)) problems.push(`${stage.id}.${side}.${c.id}: twice`);
        seen.add(c.id);
        if (!['check', 'owner', 'record'].includes(c.kind)) problems.push(`${stage.id}.${side}.${c.id}: unknown kind ${c.kind}`);
        if (c.kind === 'check' && !CHECKS.includes(c.check)) problems.push(`${stage.id}.${side}.${c.id}: unknown check ${c.check}`);
        if (c.check === 'min_days_in_stage' && !(c.days > 0)) problems.push(`${stage.id}.${side}.${c.id}: needs days`);
      }
    }
    // Rule 28: every stage that reaches people outside, or publishes, waits on the owner.
    if (index > 0 && !stage.entry?.some((c) => c.kind === 'owner' && c.id === 'owner_approval')) {
      problems.push(`${stage.id}: entry needs the owner's approval (rule 28)`);
    }
    if (index > 0 && !stage.entry?.some((c) => c.check === 'previous_stage_exited')) problems.push(`${stage.id}: entry must require the stage before to have exited`);
  });
  return problems;
}

function runCheck(c, stage, previous, evidence, now, deps) {
  switch (c.check) {
    case 'required_workflows_green': {
      const required = evidence.requiredWorkflows ?? [];
      if (!evidence.commit || required.length === 0) return 'no commit or required workflows in the evidence';
      const missing = required.filter((name) => !(evidence.workflows ?? []).some((w) => w.name === name && w.sha === evidence.commit && w.conclusion === 'success' && (w.runAttempt ?? 1) === 1));
      return missing.length ? `not green on ${evidence.commit.slice(0, 12)} at the first attempt: ${missing.join(', ')}` : null;
    }
    case 'register_valid': return deps.registerValid() ? null : 'the requirements register does not validate';
    case 'no_open_blockers': return evidence.openBlockers === 0 ? null : evidence.openBlockers == null ? 'open blockers not counted' : `${evidence.openBlockers} open blocker(s)`;
    case 'previous_stage_exited': return previous && evidence.exited?.[previous.id] === true ? null : `${previous?.id ?? 'the stage before'} has not exited`;
    case 'min_days_in_stage': {
      const started = Date.parse(evidence.stageStartedAt?.[stage.id] ?? '');
      if (!Number.isFinite(started)) return `no start date for ${stage.id}`;
      const days = Math.floor((now - started) / DAY);
      return days >= c.days ? null : `${days} of ${c.days} days`;
    }
    case 'security_txt': {
      const s = evidence.securityTxt;
      return s?.contact && Date.parse(s.expires) > now ? null : 'security.txt has no contact or has expired';
    }
    case 'changelog_has_version':
      return evidence.version && deps.changelog().includes(`[${evidence.version}]`) ? null : `CHANGELOG.md has no entry for ${evidence.version ?? 'the version'}`;
    default: return `unknown check ${c.check}`;
  }
}

/** Every criterion of one side of a stage, met or with the reason it is not. */
export function evaluate(stages, stageId, side, evidence, { now = Date.now(), deps = defaultDeps } = {}) {
  const index = stages.findIndex((s) => s.id === stageId);
  if (index < 0) throw new Error(`no stage ${stageId}`);
  const stage = stages[index];
  const results = stage[side].map((c) => {
    let reason;
    if (c.kind === 'check') reason = runCheck(c, stage, stages[index - 1], evidence, now, deps);
    else if (c.kind === 'owner') {
      const d = evidence.decisions?.[stage.id]?.[c.id];
      reason = d?.by && d?.at ? null : 'no decision by the owner recorded';
    } else {
      const r = evidence.records?.[stage.id]?.[c.id];
      reason = typeof r === 'string' && r.trim() ? null : 'no record';
    }
    return { id: c.id, kind: c.kind, text: c.text, met: reason === null, reason };
  });
  return { stage: stage.id, side, ok: results.every((r) => r.met), results };
}

const defaultDeps = {
  registerValid: () => spawnSync(process.execPath, [path.join(ROOT, 'scripts/requirements-register.js')], { stdio: 'ignore' }).status === 0,
  changelog: () => readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'),
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , command, stageId] = process.argv;
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const stages = loadStages();
  if (command === 'validate') {
    const problems = validate(stages);
    for (const p of problems) console.error(`✗ ${p}`);
    if (!problems.length) console.log(`✅ ${stages.length} release stages, each with entry and exit criteria.`);
    process.exit(problems.length ? 1 : 0);
  }
  if ((command === 'enter' || command === 'exit') && stageId && arg('--evidence')) {
    const evidence = JSON.parse(readFileSync(arg('--evidence'), 'utf8'));
    const now = arg('--now') ? Date.parse(arg('--now')) : Date.now();
    const result = evaluate(stages, stageId, command === 'enter' ? 'entry' : 'exit', evidence, { now });
    for (const r of result.results) console.log(`${r.met ? '✓' : '✗'} ${r.id}: ${r.text}${r.met ? '' : ` — ${r.reason}`}`);
    console.log(result.ok ? `✅ ${stageId} may be ${command === 'enter' ? 'entered' : 'left'}.` : `❌ ${stageId} may not be ${command === 'enter' ? 'entered' : 'left'} yet.`);
    process.exit(result.ok ? 0 : 1);
  }
  console.error('usage: stage-gate.mjs validate | enter <stage> --evidence file.json | exit <stage> --evidence file.json');
  process.exit(2);
}
