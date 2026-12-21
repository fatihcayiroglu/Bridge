// Interleaved benchmark of the desktop prototypes on Linux (WSLg or a real desktop session).
// usage: node run-benchmark-linux.mjs <out-dir> <rounds> [only,names]
// Writes the same runs.json / samples.csv layout as run-benchmark.ps1, read by summarize.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const [out, roundsArg = '10', onlyArg] = process.argv.slice(2);
const base = process.env.BENCH_BASE || '/opt/bridge-desktop-bench';
const here = path.dirname(new URL(import.meta.url).pathname);
const candidates = {
  // One display path for all: X11 (XWayland on WSLg). GPUI 0.2.2 and Iced 0.14 do not run on WSLg's Wayland
  // compositor (see the report); BENCH_DISPLAY=wayland selects native Wayland for the others.
  electron: { exe: `${base}/electron-linux/electron`, args: [`${base}/electron-app`, `--ozone-platform=${process.env.BENCH_DISPLAY === 'wayland' ? 'wayland' : 'x11'}`] },
  tauri: { exe: `${base}/target/release/bench-tauri`, args: [] },
  gpui: { exe: `${base}/target/release/bench-gpui`, args: [] },
  iced: { exe: `${base}/target/release/bench-iced`, args: [] },
  slint: { exe: `${base}/target/release/bench-slint`, args: [] },
};
// BENCH_CONFIG names a JSON list of { name, app, env, args, display }: the same application under different
// GPUs, renderers and frame caps. Without it, each application once with the defaults.
const configs = process.env.BENCH_CONFIG
  ? JSON.parse(fs.readFileSync(process.env.BENCH_CONFIG, 'utf8'))
  : Object.keys(candidates).map((app) => ({ name: app, app }));
for (const c of configs) {
  const extra = { 'gpui-gles': 'bench-gpui-gles', 'gpui-chat': 'bench-gpui-chat' };
  const binary = extra[c.app] ? { exe: `${base}/target/release/${extra[c.app]}`, args: [] } : candidates[c.app];
  if (!binary) throw new Error('unknown app ' + c.app);
  const display = c.display ?? (process.env.BENCH_DISPLAY === 'wayland' ? 'wayland' : 'x11');
  candidates[c.name] = {
    exe: binary.exe,
    args: [...(c.app === 'electron' ? [`${base}/electron-app`, `--ozone-platform=${display}`] : binary.args), ...(c.args ?? [])],
    env: c.env ?? {}, display,
  };
}
const names = configs.map((c) => c.name).filter((n) => !onlyArg || onlyArg.split(',').includes(n));
for (const n of names) if (!candidates[n].exe || !fs.existsSync(candidates[n].exe)) throw new Error(`missing binary for ${n}: ${candidates[n].exe}`);
fs.mkdirSync(out, { recursive: true });

const ticksPerSecond = 100; // USER_HZ on Linux
function tree(root) {
  const parents = new Map();
  for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      parents.set(Number(pid), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch { /* exited */ }
  }
  const ids = new Set([root]);
  for (let added = true; added;) {
    added = false;
    for (const [pid, ppid] of parents) if (ids.has(ppid) && !ids.has(pid)) { ids.add(pid); added = true; }
  }
  return [...ids];
}
function sample(root) {
  let rss = 0, pss = 0, cpu = 0, processes = 0;
  for (const pid of tree(root)) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      cpu += Number(fields[11]) + Number(fields[12]); // utime + stime
      const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      rss += Number(/^Rss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0) * 1024;
      pss += Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0) * 1024;
      processes += 1;
    } catch { /* exited between listing and reading */ }
  }
  // Column names match the Windows sampler: workingSet = RSS, privateBytes = PSS, cpu100ns from ticks.
  return { t: Date.now(), processes, workingSet: rss, privateBytes: pss, cpu100ns: (cpu / ticksPerSecond) * 1e7 };
}

// One uinput helper for the whole run: the compositor sees the same two input devices throughout.
let uinput = null;
if (process.env.BENCH_INPUT === 'uinput') {
  uinput = spawn(process.env.BENCH_UINPUT || `${base}/bin/uinput-keys`, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    uinput.stdout.once('data', (d) => (String(d).startsWith('ready') ? resolve() : reject(new Error('uinput-keys: ' + d))));
    uinput.once('exit', (code) => reject(new Error('uinput-keys exited ' + code)));
  });
}

const runs = [];
const rounds = Number(roundsArg);
for (let round = 0; round < rounds; round += 1) {
  const order = names.map((_, i) => names[(i + round) % names.length]);
  for (const name of order) {
    const dir = path.join(out, `${String(round).padStart(2, '0')}-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(dir, 'app.log');
    fs.rmSync(log, { force: true });
    const profile = path.join(dir, 'profile');
    const env = {
      ...process.env, BENCH_OUT: log, BENCH_FIXTURE_DIR: `${base}/fixture`, BENCH_WEB_DIR: `${base}/web`,
      BENCH_PROFILE: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: `${profile}/cache`, XDG_DATA_HOME: `${profile}/data`,
    };
    const spawned = Date.now();
    // Every candidate runs as the desktop session user (sandbox on), through setpriv's exec so no
    // extra parent process stays in the sampled tree.
    const uid = process.env.BENCH_UID || '1000';
    // Session defaults are WSLg's; a native desktop passes its own (the live-USB kit sets these).
    Object.assign(env, {
      HOME: process.env.BENCH_HOME || '/home/fatih',
      XDG_RUNTIME_DIR: process.env.BENCH_XDG_RUNTIME_DIR || '/mnt/wslg/runtime-dir',
      WAYLAND_DISPLAY: process.env.BENCH_WAYLAND_DISPLAY || 'wayland-0',
      DISPLAY: process.env.BENCH_X_DISPLAY || ':0',
    });
    if (process.env.BENCH_XAUTHORITY) env.XAUTHORITY = process.env.BENCH_XAUTHORITY;
    if (process.env.BENCH_DBUS) env.DBUS_SESSION_BUS_ADDRESS = process.env.BENCH_DBUS;
    if ((candidates[name].display ?? process.env.BENCH_DISPLAY) !== 'wayland') { delete env.WAYLAND_DISPLAY; env.GDK_BACKEND = 'x11'; }
    Object.assign(env, candidates[name].env ?? {});
    if (process.env.BENCH_COLD === '1') {
      // Cold start: nothing of the application in the page cache.
      fs.writeFileSync('/proc/sys/vm/drop_caches', '3');
      await sleep(1500);
    }
    // Per-candidate overrides, e.g. BENCH_ENV_gpui='WAYLAND_DISPLAY=' to use X11 for that toolkit only.
    for (const pair of (process.env['BENCH_ENV_' + name] || '').split(' ').filter(Boolean)) {
      const [key, ...rest] = pair.split('=');
      if (rest.join('=') === '') delete env[key]; else env[key] = rest.join('=');
    }
    fs.mkdirSync(profile, { recursive: true });
    fs.chownSync(dir, Number(uid), Number(uid)); fs.chownSync(profile, Number(uid), Number(uid));
    const child = spawn('setpriv', ['--reuid=' + uid, '--regid=' + uid, '--init-groups', candidates[name].exe, ...candidates[name].args],
      { env, stdio: ['ignore', 'ignore', fs.openSync(path.join(dir, 'stderr.log'), 'w')] });
    let exited = false;
    child.on('exit', () => { exited = true; });
    const samples = [];
    const limitMs = 90_000 + Math.max(Number(process.env.BENCH_SCROLL_S) || 10, Number(process.env.BENCH_STREAM_S) || 10) * 1000;
    // Chat workload: once the app logs typing_ready, inject 30 real X11 key presses (XTEST via xdotool,
    // as the desktop user) about 100 ms apart into the "Bridge bench" window. Each key's injection time is
    // taken just before xdotool starts (inject_start) and after it returns (inject_end); the app logs when
    // the frame showing that key was presented, so present - inject_end is a lower bound on input latency.
    let typing = null;
    const xenv = { ...env, DISPLAY: process.env.BENCH_X_DISPLAY || ':0' };
    delete xenv.WAYLAND_DISPLAY;
    const xdo = (args) => new Promise((resolve) => {
      let text = '';
      const p = spawn('setpriv', ['--reuid=' + uid, '--regid=' + uid, '--init-groups', 'xdotool', ...args], { env: xenv, stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout.on('data', (d) => { text += d; }); p.stderr.on('data', (d) => { text += d; });
      p.on('exit', () => resolve(text.trim())); p.on('error', (e) => resolve(String(e)));
    });
    // BENCH_INPUT=uinput (native desktops): kernel-level keyboard and pointer from the uinput-keys helper, the
    // same path as physical devices on Wayland and X11. One click in the middle of the desktop (every benchmark
    // window opens centred, and every implementation takes keys anywhere in its window), then 30 keys; each key's
    // time is taken by the helper right after the key-down event is written.
    async function injectUinput() {
      const lines = [];
      let waiting = null;
      const next = () => new Promise((resolve) => { if (lines.length) resolve(lines.shift()); else waiting = resolve; });
      uinput.stdout.removeAllListeners('data');
      let buffer = '';
      uinput.stdout.on('data', (d) => {
        buffer += d;
        let i;
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
          if (waiting) { const w = waiting; waiting = null; w(line); } else lines.push(line);
        }
      });
      uinput.stdin.write('click 0.5 0.5\n');
      const clicked = await next();
      await sleep(400);
      const starts = [];
      for (let k = 0; k < 30; k += 1) {
        uinput.stdin.write(`key ${'abcdefghijklmnopqrstuvwxyz'[k % 26]}\n`);
        starts.push(Number((await next()).split(' ')[1]));
        await sleep(110);
      }
      fs.appendFileSync(log, `inject_window uinput ${clicked}\ninject_start ${starts.join(',')}\ninject_end ${starts.join(',')}\ninject_unfocused -1\n`);
    }
    async function inject() {
      if (process.env.BENCH_INPUT === 'uinput') return injectUinput();
      // The application's own visible window (by process id, so no other window with the same title can match),
      // activated, then a real (XTEST) click on the composer, 32 px above the bottom edge in every implementation.
      let target = '';
      for (let tries = 0; tries < 20 && !target; tries += 1) {
        const ids = (await xdo(['search', '--onlyvisible', '--name', 'Bridge bench'])).split('\n').filter((s) => /^\d+$/.test(s));
        for (const id of ids) {
          const pid = await xdo(['getwindowpid', id]);
          if (tree(child.pid).includes(Number(pid))) { target = id; break; }
        }
        if (!target && ids.length === 1) target = ids[0]; // toolkits that do not set _NET_WM_PID
        if (!target) await sleep(250);
      }
      // WSLg's compositor only gives X keyboard focus to the window that is in the foreground on the Windows
      // desktop, so the X input focus is also set directly (XSetInputFocus) before and after the click.
      await xdo(['windowactivate', '--sync', target]);
      await xdo(['windowfocus', '--sync', target]);
      await xdo(['mousemove', '--window', target, '600', '768', 'click', '1']);
      await xdo(['windowfocus', '--sync', target]);
      await sleep(300);
      const focused = await xdo(['getwindowfocus', '-f']);
      fs.appendFileSync(log, `inject_window ${target || 'none'} focused=${focused}\n`);
      const starts = [], ends = [];
      let unfocused = 0;
      for (let k = 0; k < 30; k += 1) {
        // WSLg's window manager hands X keyboard focus to whichever window is in the foreground on the Windows
        // desktop and can take it back at any time, so the focus is checked (and set) before every key, and the
        // focus and the key go in one xdotool call. A key that still lands elsewhere is simply not shown; the
        // summary pairs only shown keys with their injection and reports how many arrived.
        for (let tries = 0; tries < 6 && (await xdo(['getwindowfocus', '-f'])) !== target; tries += 1) {
          await xdo(['windowfocus', '--sync', target]);
        }
        if ((await xdo(['getwindowfocus', '-f'])) !== target) unfocused += 1;
        starts.push(Date.now());
        await xdo(['windowfocus', '--sync', target, 'key', '--clearmodifiers', 'abcdefghijklmnopqrstuvwxyz'[k % 26]]);
        ends.push(Date.now());
        await sleep(100);
      }
      fs.appendFileSync(log, `inject_start ${starts.join(',')}\ninject_end ${ends.join(',')}\ninject_unfocused ${unfocused}\n`);
    }
    while (!exited && Date.now() - spawned < limitMs) {
      samples.push(sample(child.pid));
      if (!typing && fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('typing_ready')) typing = inject();
      await sleep(150);
    }
    if (typing) await typing;
    const timedOut = !exited;
    if (timedOut) for (const pid of tree(child.pid).reverse()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.writeFileSync(path.join(dir, 'samples.csv'), ['t,processes,workingSet,privateBytes,cpu100ns', ...samples.map((s) => [s.t, s.processes, s.workingSet, s.privateBytes, s.cpu100ns].join(','))].join('\n'));
    const marks = {};
    const info = {};
    let frames = [];
    for (const line of fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) {
      const [key, value] = line.split(' ', 2);
      if (key === 'frames') frames = value.split(',').map(Number);
      else if (key && /^-?\d+(\.\d+)?$/.test(value ?? '')) marks[key] = Number(value);
      else if (key) info[key] = line.slice(key.length + 1);
    }
    const complete = Boolean(marks.done && frames.length);
    runs.push({ round, name, spawn: spawned, timedOut, marks, info, frames, client: '1200x800', complete });
    fs.writeFileSync(path.join(out, 'runs.json'), JSON.stringify(runs, null, 1)); // survives an interrupted session
    if (process.env.BENCH_AFTER_RUN) spawn('bash', ['-c', process.env.BENCH_AFTER_RUN], { stdio: 'ignore' }); // e.g. copy results to the USB stick
    console.log(`${String(round).padStart(2, '0')} ${name.padEnd(9)} complete=${complete} startup_ms=${marks.first_frame ? marks.first_frame - spawned : '-'} frames=${frames.length}`);
    fs.rmSync(profile, { recursive: true, force: true });
    await sleep(2000);
  }
}
if (uinput) { uinput.stdin.write('quit\n'); uinput.stdin.end(); }
fs.writeFileSync(path.join(out, 'runs.json'), JSON.stringify(runs, null, 1));
console.log(`runs=${runs.length} incomplete=${runs.filter((r) => !r.complete).length}`);
