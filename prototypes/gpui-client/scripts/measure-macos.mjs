// Start, memory and processor of the native client on macOS, against a disposable loopback server:
//   bash devserver/up-macos.sh start
//   node scripts/measure-macos.mjs target/release/bridge-gpui http://127.0.0.1:3901 [rounds]
// Prints one JSON line per round. The time to the first picture is from the start of the process until
// the client reports a frame (GPUI_FRAME_STATS): handed to the system, not lit on the glass. The first
// round after a build is the nearest to a cold start that needs no rights over the system.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [program, base, rounds = '5'] = process.argv.slice(2);
if (!program || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base ?? '')) throw new Error('program and a loopback lab URL, please');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const post = async (path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const username = `mac${randomBytes(5).toString('hex')}`;
const password = `Lab!${randomBytes(12).toString('hex')}`;
const account = await post('/api/v1/register', { username, password, displayName: 'Measured', email: `${username}@gpui-client.test`, birthDate: '1990-01-01' });
const Authorization = `Bearer ${account.token}`;
const csrf = await fetch(`${base}/api/csrf-token`, { headers: { Authorization } }).then((r) => r.json());
await post('/api/v1/servers', { name: 'Measured' }, { Authorization, 'X-CSRF-Token': csrf.csrfToken ?? csrf.token });

const lines = (file) => { try { return readFileSync(file, 'utf8').trim().split('\n').filter((l) => /^[\d.]+,/.test(l)); } catch { return []; } };
const processor = (pid) => {
  const [seconds, minutes, hours = 0] = execFileSync('ps', ['-o', 'cputime=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(':').map(Number).reverse();
  return seconds + 60 * minutes + 3600 * hours;
};
const megabytes = (text, unit) => Math.round(Number(text) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit] * 10) / 10;
const memory = (pid) => {
  const report = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8' });
  const own = /Footprint: ([\d.]+) (KB|MB|GB)/.exec(report);
  const resident = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) / 1024;
  const graphics = report.split('\n').filter((l) => /IOSurface|IOAccelerator/.test(l)).map((l) => l.trim().replace(/\s+/g, ' '));
  return { footprintMb: own && megabytes(own[1], own[2]), residentMb: Math.round(resident), graphics };
};

for (let round = 1; round <= Number(rounds); round++) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-measure-'));
  const stats = join(dir, 'frames.csv');
  const began = performance.now();
  const client = spawn(resolve(program), ['--data-dir', join(dir, 'data'), '--exit-after', '60'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, BRIDGE_URL: base, BRIDGE_USER: username, BRIDGE_PASSWORD: password, GPUI_FRAME_STATS: stats },
  });
  const left = new Promise((done) => client.on('exit', done));
  while (!lines(stats).length && client.exitCode === null && performance.now() - began < 20_000) await sleep(2);
  const firstFrameMs = Math.round(performance.now() - began);
  if (!lines(stats).length) throw new Error('no picture');
  await sleep(15_000);
  const before = { cpu: processor(client.pid), frames: lines(stats).length, at: performance.now() };
  await sleep(30_000);
  const rest = (performance.now() - before.at) / 1000;
  const used = processor(client.pid) - before.cpu;
  console.log(JSON.stringify({
    round, firstFrameMs, ...memory(client.pid),
    restSeconds: Math.round(rest), restCpuSeconds: Math.round(used * 100) / 100, restCpuPercentOfOneCore: Math.round((used / rest) * 10_000) / 100,
    restFrames: lines(stats).length - before.frames, exit: await left,
  }));
}
