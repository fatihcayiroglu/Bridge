import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every OS command is a mock. No service is bound to 10.77.0.2, and the
// deliberately foreign process is kept alive even on the V36 negative run.
const turnUrl = new URL('./turn.mjs', import.meta.url).href;
function simulate(mode, action = 'preflight') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-turn-owner-'));
  let foreign;
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(dir, 'logs'));
    if (mode === 'claimed-foreign') {
      // A DIFFERENT controller's turnserver-shaped command line: not owned.
      foreign = spawn('/bin/sh', ['-c', 'while :; do sleep 1; done', '--listening-ip=10.77.0.2'], {
        argv0: 'turnserver', stdio: 'ignore',
      });
      assert.ok(Number.isSafeInteger(foreign.pid) && foreign.pid > 0);
    }
    const ss = `#!/bin/sh
case "$SS_MODE" in
  failed) exit 31 ;;
  hidden) printf 'udp UNCONN 0 0 10.77.0.2:3478 0.0.0.0:*\\n' ;;
  occupied|claimed-foreign) printf 'udp UNCONN 0 0 10.77.0.2:3478 0.0.0.0:* users:(("turnserver",pid=%s,fd=7))\\n' "$OTHER_PID" ;;
esac
exit 0
`;
    fs.writeFileSync(path.join(bin, 'ss'), ss, { mode: 0o755 });
    const script = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { Turn } from ${JSON.stringify(turnUrl)};
const t = new Turn(${JSON.stringify(dir)});
// Never actually send a signal in a regression against old code.
const action = ${JSON.stringify(action)};
let dialAttempts = 0;
if (action === 'start-missing') {
  net.createConnection = () => { dialAttempts++; throw new Error('probed TCP before spawning TURN'); };
}
const oldKill = process.kill;
const owned = action.startsWith('stop-owned') ? spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' }) : null;
if (action === 'stop-unowned') {
  t.proc = { pid: process.pid, exitCode: null, signalCode: null,
    kill: () => fs.appendFileSync(${JSON.stringify(path.join(dir, 'signals'))}, 'child-kill\\n') };
}
if (!owned) process.kill = (pid, sig) => { fs.appendFileSync(${JSON.stringify(path.join(dir, 'signals'))}, pid + ':' + sig + '\\n'); return true; };
else t.proc = owned;
let result = 'allowed';
try {
  if (action === 'preflight') await t.clearForeignListeners();
  else if (action === 'start' || action === 'start-missing') await t.start();
  else await t.stop();
} catch { result = 'blocked'; }
process.kill = oldKill;
if (owned) { try { oldKill(-owned.pid, 'SIGKILL'); } catch {} }
console.log(JSON.stringify({ result, dialAttempts, signals: fs.existsSync(${JSON.stringify(path.join(dir,'signals'))}) ? fs.readFileSync(${JSON.stringify(path.join(dir,'signals'))}, 'utf8') : '', history: t.history.map(h => h.event) }));
`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 7000,
      env: { ...process.env, PATH: action === 'start-missing' ? bin : bin + path.delimiter + process.env.PATH, SS_MODE: mode, OTHER_PID: String(foreign?.pid || process.pid) },
    });
    assert.equal(r.status, 0, `mode=${mode} action=${action}: ${r.stderr} ${r.stdout}`);
    return JSON.parse(r.stdout.trim());
  } finally {
    if (foreign) foreign.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('pre-existing lab-address turnserver is never killed unless this controller owns it', () => {
  const r = simulate('claimed-foreign');
  assert.equal(r.result, 'blocked');
  assert.equal(r.signals, '');
  assert.deepEqual(r.history, []);
});

test('foreign TURN endpoint is rejected without signaling its PID', () => {
  const r = simulate('occupied');
  assert.equal(r.result, 'blocked');
  assert.equal(r.signals, '');
});

test('failed ss inspection blocks startup instead of treating port as free', () => {
  assert.equal(simulate('failed').result, 'blocked');
});

test('listener with concealed PID is still a collision and blocks startup', () => {
  assert.equal(simulate('hidden').result, 'blocked');
});

test('empty verified endpoint permits startup preflight', () => {
  assert.equal(simulate('free').result, 'allowed');
});

test('an occupied port blocks start before spawning coturn or writing history', () => {
  const r = simulate('occupied', 'start');
  assert.equal(r.result, 'blocked');
  assert.deepEqual(r.history, []);
});

test('stop refuses to signal a group it did not spawn', () => {
  const r = simulate('free', 'stop-unowned');
  assert.equal(r.result, 'blocked');
  assert.equal(r.signals, '');
});

test('stop verifies its own process group exits before publishing completion', () => {
  const r = simulate('free', 'stop-owned');
  assert.equal(r.result, 'allowed');
  assert.equal(r.history.filter(e => e.startsWith('stop:')).length, 1);
});

test('stop does not report success while an unowned listener persists', () => {
  const r = simulate('hidden', 'stop-owned-hidden');
  assert.equal(r.result, 'blocked');
  assert.equal(r.history.filter(e => e.startsWith('stop:')).length, 0);
});

test('missing coturn binary is a handled startup failure, not an unhandled event', () => {
  // This fixture PATH contains no turnserver executable; node is invoked by
  // absolute path. The old implementation crashed on the async spawn error.
  const r = simulate('free', 'start-missing');
  assert.equal(r.result, 'blocked');
  assert.equal(r.dialAttempts, 0);
  assert.equal(r.signals, '');
});
