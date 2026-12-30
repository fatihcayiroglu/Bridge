#!/usr/bin/env node
'use strict';
// Who works on what, for sessions that do not see each other: docs/requirements/CLAIMS.tsv on the shared branch. A claim is pushed
// BEFORE the work starts; a push that is refused means that somebody else was faster, and nothing was claimed.
//   node scripts/claim-work.js                                          what is claimed, and whether this copy is behind
//   node scripts/claim-work.js take D28-01-09 --by mac --what "Several accounts" [--hours 24]
//   node scripts/claim-work.js done D28-01-09 --by mac
// Ids are those of docs/requirements/REGISTER.tsv or MR- rows; D28-01 stands for everything below it. The working tree is not touched
// except that a copy without commits of its own is moved forward to the claim.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE = 'docs/requirements/CLAIMS.tsv';
const COLUMNS = 'ids\tby\tsince\tuntil\twhat';
const MOST_HOURS = 72;
const ID = /^(?:D\d+(?:-\d+){0,2}|MR-[0-9A-Z]+(?:-\d+)?)$/;

const parse = (text) => text.split('\n').slice(1).filter(Boolean).map((line) => {
  const [ids, by, since, until, what] = line.split('\t');
  return { ids: ids.split(' '), by, since, until, what };
});
const print = (claims) => `${[COLUMNS, ...claims.map((c) => [c.ids.join(' '), c.by, c.since, c.until, c.what].join('\t'))].join('\n')}\n`;
/** The same, or one is a part of the other. */
const overlap = (a, b) => a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
const current = (claims, now) => claims.filter((c) => Date.parse(c.until) > now);

/** The claims afterwards, or why it cannot be. */
// A claim changes one file of notes and nothing that is built or tested, so it starts no CI run: GitHub leaves out
// push and pull request runs for a head commit that says [skip ci]. The next commit with code runs the whole matrix.
function claimMessage(verb, { by, ids }) {
  return `chore(claims): ${by} ${verb === 'take' ? 'takes' : 'is done with'} ${ids.join(' ')} [skip ci]`;
}

function take(claims, { ids, by, what, hours }, now) {
  const open = current(claims, now);
  const held = open.find((c) => c.by !== by && c.ids.some((one) => ids.some((id) => overlap(one, id))));
  if (held) return { refused: `${held.ids.join(' ')} is claimed by ${held.by} until ${held.until}: ${held.what}` };
  const stamp = (t) => `${new Date(t).toISOString().slice(0, 16)}Z`;
  const kept = open.map((c) => (c.by === by ? { ...c, ids: c.ids.filter((id) => !ids.includes(id)) } : c)).filter((c) => c.ids.length);
  return { claims: [...kept, { ids, by, since: stamp(now), until: stamp(now + hours * 3_600_000), what }] };
}
function done(claims, { ids, by }, now) {
  const mine = current(claims, now).some((c) => c.by === by && c.ids.some((id) => ids.includes(id)));
  if (!mine) return { refused: `${by} has no claim on ${ids.join(' ')}` };
  return { claims: current(claims, now).map((c) => (c.by === by ? { ...c, ids: c.ids.filter((id) => !ids.includes(id)) } : c)).filter((c) => c.ids.length) };
}

function options(args) {
  const ids = [], said = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith('--')) { said[args[i].slice(2)] = args[i + 1]; i += 1; } else ids.push(args[i]);
  }
  const by = String(said.by ?? '').trim(), what = String(said.what ?? '').replace(/\s+/g, ' ').trim(), hours = Number(said.hours ?? 24);
  if (!ids.length || ids.some((id) => !ID.test(id))) throw new Error('Say which ids: D28-01-09, D28-01, MR-13 …');
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(by)) throw new Error('--by: a short name for this session, a-z, 0-9 and hyphens (no personal data: the repository is public)');
  if (!(hours > 0 && hours <= MOST_HOURS)) throw new Error(`--hours: 1 to ${MOST_HOURS}`);
  return { ids: [...new Set(ids)], by, what, hours };
}

function run(argv, { cwd = path.join(__dirname, '..'), now = Date.now(), say = console.log } = {}) {
  const git = (args, more = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...more }).trim();
  const [verb = 'list', ...rest] = argv;
  if (!['list', 'take', 'done'].includes(verb)) throw new Error('list, take or done');
  const asked = verb === 'list' ? null : options(rest);
  if (verb === 'take' && !asked.what) throw new Error('--what: one line about what will be done');
  const branch = git(['branch', '--show-current']);
  const remote = `refs/remotes/origin/${branch}`;

  for (let round = 0; round < 4; round += 1) {
    git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:${remote}`]);
    const head = git(['rev-parse', remote]);
    let text = COLUMNS;
    try { text = git(['show', `${head}:${FILE}`]); } catch { /* The first claim. */ }
    const claims = parse(text);
    if (verb === 'list') {
      const behind = Number(git(['rev-list', '--count', `HEAD..${remote}`]));
      if (behind) say(`This copy is ${behind} commits behind origin/${branch}: take them in before you start.`);
      const open = current(claims, now);
      say(open.length ? open.map((c) => `${c.ids.join(' ')}  ${c.by}, until ${c.until}: ${c.what}`).join('\n') : 'Nothing is claimed.');
      return 0;
    }
    const result = verb === 'take' ? take(claims, asked, now) : done(claims, asked, now);
    if (result.refused) { say(result.refused); return 1; }

    // The commit is made on top of the remote branch beside the working tree, so that unfinished work stays out of it.
    const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claim-')), 'index');
    try {
      const env = { ...process.env, GIT_INDEX_FILE: index };
      git(['read-tree', head], { env });
      const blob = git(['hash-object', '-w', '--stdin'], { input: print(result.claims) });
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${FILE}`], { env });
      const commit = git(['commit-tree', git(['write-tree'], { env }), '-p', head, '-m', claimMessage(verb, asked)]);
      try { git(['push', '--quiet', 'origin', `${commit}:refs/heads/${branch}`]); } catch (err) {
        if (/rejected|fetch first|non-fast-forward|cannot lock ref|failed to update ref/i.test(String(err.stderr))) continue; // Somebody pushed meanwhile: look again.
        throw err;
      }
      git(['update-ref', remote, commit]);
      try { git(['merge', '--ff-only', '--quiet', commit]); } catch { say(`Pushed. This copy has work of its own: merge origin/${branch} before the next push.`); }
      say(`${verb === 'take' ? 'Claimed' : 'Done'}: ${asked.ids.join(' ')}`);
      return 0;
    } finally { fs.rmSync(path.dirname(index), { recursive: true, force: true }); }
  }
  say('The branch keeps moving; nothing was claimed. Try again.');
  return 1;
}

module.exports = { run, take, done, parse, print, overlap, claimMessage };
if (require.main === module) {
  try { process.exitCode = run(process.argv.slice(2)); } catch (err) { console.error(String(err.stderr || err.message).trim()); process.exitCode = 1; }
}
