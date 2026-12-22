// Summary of a native Linux run (live-USB kit): run-benchmark-linux.mjs output plus native/sampler.sh.
// usage: node summarize-native.mjs <run-dir> <gpu.csv>
// Per configuration, median over complete runs:
//  - start-up, frame rate, frame-time p50/p95/p99 and dropped frames. "Dropped" is an interval longer than
//    1.5 times that run's median interval, so the same rule holds at 60, 120 and 144 Hz.
//  - process-tree memory (PSS, RSS) idle and peak; CPU % of one core while idle and while active.
//  - GPU busy and memory per GPU, and power (SoC, NVIDIA board, CPU package, battery): the active window
//    (scroll or stream) minus the pre-launch baseline for memory.
//  - proof of the renderer: Electron's WebGL renderer and compositing state, GPUI's Vulkan adapter (Blade's
//    log), and whether the NVIDIA GPU was awake. A run is flagged when the proof contradicts the configuration.
import fs from 'node:fs';
import path from 'node:path';

const [dir, gpuCsv] = process.argv.slice(2);
const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
const q = (v, p) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const med = (v) => q(v.filter((x) => x !== null && x !== undefined && Number.isFinite(x)), 0.5);
const mean = (v) => { const f = v.filter(Number.isFinite); return f.length ? f.reduce((a, b) => a + b, 0) / f.length : null; };
const r1 = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

let gpu = [];
if (gpuCsv && fs.existsSync(gpuCsv)) {
  const [head, ...lines] = fs.readFileSync(gpuCsv, 'utf8').trim().split('\n');
  const cols = head.split(',');
  gpu = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], cols[i] === 'nv_state' || cols[i] === 'bat_status' ? v : (v === '' ? NaN : Number(v))])));
}
const windowStats = (from, to) => {
  const w = gpu.filter((g) => g.t >= from && g.t <= to);
  const col = (k) => mean(w.map((g) => g[k]));
  return {
    n: w.length, amdBusy: col('amd_busy'), amdVram: col('amd_vram_mb'), amdGtt: col('amd_gtt_mb'), amdPower: col('amd_power_w'),
    nvAwake: w.length ? w.filter((g) => g.nv_state === 'active').length / w.length : null,
    nvUtil: col('nv_util'), nvMem: col('nv_mem_mb'), nvPower: col('nv_power_w'), cpuPkg: col('cpu_pkg_w'),
    battery: w.some((g) => g.bat_status === 'Discharging') ? col('bat_w') : null,
  };
};

const byName = {};
for (const r of runs) (byName[r.name] ??= []).push(r);
const result = {};
for (const [name, list] of Object.entries(byName)) {
  const per = list.map((r) => {
    const runDir = path.join(dir, `${String(r.round).padStart(2, '0')}-${name}`);
    const m = r.marks;
    const activeFrom = m.scroll_start ?? m.stream_start, activeTo = m.scroll_end ?? m.stream_end;
    let rows = [];
    try { rows = fs.readFileSync(path.join(runDir, 'samples.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').map(Number)); } catch { /* missing */ }
    const pick = (from, to) => rows.filter((x) => x[0] >= from && x[0] <= to);
    const cpuPct = (rs) => (rs.length > 1 ? (100 * (rs.at(-1)[4] - rs[0][4]) / 1e7) / ((rs.at(-1)[0] - rs[0][0]) / 1000) : null);
    const idle = m.first_frame && activeFrom ? pick(m.first_frame + 1000, activeFrom) : [];
    const active = activeFrom ? pick(activeFrom, activeTo) : [];
    const frames = r.frames ?? [];
    const p50 = q(frames, 0.5);
    let stderr = '';
    try { stderr = fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'); } catch { /* none */ }
    const adapter = /Adapter: "?([^"\n]+)"?/.exec(stderr)?.[1] ?? null;
    const baseline = windowStats(r.spawn - 4000, r.spawn - 200);
    const act = activeFrom ? windowStats(activeFrom, activeTo) : null;
    const idleGpu = m.first_frame && activeFrom ? windowStats(m.first_frame + 1000, activeFrom) : null;
    return {
      complete: r.complete,
      startup: m.first_frame ? m.first_frame - r.spawn : null,
      fps: frames.length ? 1000 / mean(frames) : null, p50, p95: q(frames, 0.95), p99: q(frames, 0.99),
      dropped: frames.length && p50 ? (100 * frames.filter((f) => f > 1.5 * p50).length) / frames.length : null,
      idlePss: idle.length ? idle.at(-1)[3] / 2 ** 20 : null, idleRss: idle.length ? idle.at(-1)[2] / 2 ** 20 : null,
      peakPss: rows.length ? Math.max(...rows.map((x) => x[3])) / 2 ** 20 : null,
      processes: rows.length ? Math.max(...rows.map((x) => x[1])) : null,
      idleCpu: cpuPct(idle), activeCpu: cpuPct(active),
      amdBusy: act?.amdBusy, nvUtil: act?.nvUtil, nvAwake: act?.nvAwake,
      amdMemDelta: act && baseline.n ? (act.amdVram + act.amdGtt) - (baseline.amdVram + baseline.amdGtt) : null,
      nvMemDelta: act && baseline.n && Number.isFinite(act.nvMem) ? act.nvMem - (Number.isFinite(baseline.nvMem) ? baseline.nvMem : 0) : null,
      amdPower: act?.amdPower, nvPower: act?.nvPower, cpuPkg: act?.cpuPkg, battery: act?.battery,
      idleBattery: idleGpu?.battery, idleAmdPower: idleGpu?.amdPower, idleCpuPkg: idleGpu?.cpuPkg,
      renderer: r.info?.renderer ?? null, compositing: r.info?.gpu_compositing ?? null, adapter,
    };
  });
  const ok = per.filter((p) => p.complete);
  const c = (k, d = 1) => r1(med(ok.map((p) => p[k])), d);
  const expectNv = /-nv\b|-nv-/.test(name + '-'), expectSw = /-sw\b/.test(name);
  const contradictions = ok.filter((p) => {
    if (p.compositing && !p.compositing.startsWith('enabled') && !expectSw) return true; // Chromium fell back to software
    if (p.adapter && !expectSw && /llvmpipe|lavapipe/i.test(p.adapter)) return true; // GPUI on a CPU device
    if (p.renderer && !expectSw && /llvmpipe|SwiftShader|softpipe/i.test(p.renderer)) return true;
    if (expectNv && p.nvAwake !== null && p.nvAwake < 0.5) return true; // NVIDIA GPU asleep while it should render
    return false;
  }).length;
  result[name] = {
    runs: list.length, complete: ok.length, softwareOrWrongGpuRuns: contradictions,
    startupMs: c('startup', 0), fps: c('fps'), frameP50: c('p50', 2), frameP95: c('p95', 2), frameP99: c('p99', 2), droppedPct: c('dropped', 2),
    idlePssMB: c('idlePss', 0), idleRssMB: c('idleRss', 0), peakPssMB: c('peakPss', 0), processes: c('processes', 0),
    idleCpuPct: c('idleCpu'), activeCpuPct: c('activeCpu'),
    amdBusyPct: c('amdBusy'), nvUtilPct: c('nvUtil'), nvAwakeFraction: c('nvAwake', 2), amdGpuMemDeltaMB: c('amdMemDelta', 0), nvMemDeltaMB: c('nvMemDelta', 0),
    socPowerW: c('amdPower', 2), nvPowerW: c('nvPower', 2), cpuPackageW: c('cpuPkg', 2), batteryW: c('battery', 2),
    idleSocPowerW: c('idleAmdPower', 2), idleCpuPackageW: c('idleCpuPkg', 2), idleBatteryW: c('idleBattery', 2),
    renderer: [...new Set(ok.map((p) => p.renderer).filter(Boolean))].join(' | ') || null,
    compositing: [...new Set(ok.map((p) => p.compositing).filter(Boolean))].join(' | ') || null,
    vulkanAdapter: [...new Set(ok.map((p) => p.adapter).filter(Boolean))].join(' | ') || null,
  };
}
fs.writeFileSync(path.join(dir, 'summary-native.json'), JSON.stringify(result, null, 1));
const keys = ['complete', 'softwareOrWrongGpuRuns', 'startupMs', 'fps', 'frameP99', 'droppedPct', 'idlePssMB', 'activeCpuPct', 'amdBusyPct', 'nvUtilPct', 'socPowerW', 'nvPowerW', 'cpuPackageW', 'batteryW'];
console.log(['config', ...keys].join(' | '));
for (const [n, v] of Object.entries(result)) console.log([n, ...keys.map((k) => v[k] ?? '-')].join(' | '));
for (const [n, v] of Object.entries(result)) console.log(`${n}: renderer=${v.renderer ?? '-'} compositing=${v.compositing ?? '-'} vulkan=${v.vulkanAdapter ?? '-'}`);
