#!/usr/bin/env node
// P8-04 / X-P8-C — drive scripts/media-bench/encode-bench.html in a local Chromium and combine its
// per-codec FPS with host CPU, GPU identity and power telemetry.
//
// The HTML page is the measurement. This harness only serves it on loopback, waits for window.__encodeBench,
// samples the host around the run, and writes one JSON document. It does not claim hardware acceleration,
// power consumption, multi-stream budgets or other GPUs: those are either measured by the page (FPS/support)
// or reported as unavailable with a reason.
//
// Usage:
//   node scripts/media-bench/encode-bench-harness.mjs [--out=result.json] [--headed] [--timeout-ms=180000]

import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus, freemem, platform, release, totalmem } from 'node:os';

const PAGE = fileURLToPath(new URL('./encode-bench.html', import.meta.url));

export function parseHarnessArgs(argv) {
  const opts = { out: null, headed: false, timeoutMs: 180_000, executable: null, channel: null, multiStream: false };
  for (const arg of argv) {
    if (arg === '--headed') { opts.headed = true; continue; }
    if (arg === '--multi-stream') { opts.multiStream = true; continue; }
    const e = /^--executable=(.+)$/.exec(arg);
    if (e) { opts.executable = e[1]; continue; }
    const c = /^--channel=(.+)$/.exec(arg);
    if (c) { opts.channel = c[1]; continue; }
    const m = /^--out=(.+)$/.exec(arg);
    if (m) { opts.out = m[1]; continue; }
    const t = /^--timeout-ms=(\d+)$/.exec(arg);
    if (t) { opts.timeoutMs = Number(t[1]); continue; }
    if (arg.startsWith('--')) throw new Error(`unknown harness option: ${arg}`);
  }
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000) throw new RangeError('--timeout-ms must be an integer >= 1000');
  return opts;
}

export function isHarnessPageRequest(reqUrl) {
  const pathname = new URL(reqUrl, 'http://127.0.0.1').pathname;
  return pathname === '/' || pathname === '/index.html';
}

export function selectBenchResults(multiStream) {
  return multiStream ? globalThis.__encodeBenchMulti : globalThis.__encodeBench;
}

function cpuTimes(times) {
  const values = Object.values(times ?? {});
  const total = values.reduce((n, v) => n + (Number.isFinite(v) ? v : 0), 0);
  const idle = Number.isFinite(times?.idle) ? times.idle : 0;
  return { idle, total };
}

export function hostSnapshot() {
  const all = cpus();
  return {
    capturedAt: new Date().toISOString(),
    platform: `${platform()} ${release()}`,
    cpus: all.length,
    cpuModel: all[0]?.model ?? null,
    memoryGiB: { total: +(totalmem() / 2 ** 30).toFixed(2), free: +(freemem() / 2 ** 30).toFixed(2) },
    cpu: all.reduce((acc, cpu) => ({ idle: acc.idle + cpuTimes(cpu.times).idle, total: acc.total + cpuTimes(cpu.times).total }), { idle: 0, total: 0 }),
  };
}

export function cpuUtilizationBetween(before, after) {
  const a = before?.cpu;
  const b = after?.cpu;
  if (!a || !b) return null;
  const idle = Math.max(0, b.idle - a.idle);
  const total = Math.max(0, b.total - a.total);
  if (!total) return null;
  return Math.round(((total - idle) / total) * 1000) / 10;
}

export function readPowerSample() {
  if (process.platform !== 'linux') {
    return { available: false, reason: `no portable power-consumption API on ${process.platform}; use a hardware meter or OS power API` };
  }
  try {
    const base = '/sys/class/power_supply';
    const cells = readdirSync(base).filter((name) => existsSync(`${base}/${name}/power_now`));
    if (!cells.length) return { available: false, reason: 'no power_now interface under /sys/class/power_supply' };
    const microwatts = cells.reduce((sum, name) => sum + (Number(readFileSync(`${base}/${name}/power_now`, 'utf8')) || 0), 0);
    return { available: true, unit: 'microwatts', total: microwatts, watts: +(microwatts / 1e6).toFixed(3), cells };
  } catch (err) {
    return { available: false, reason: `power read failed: ${err.message}` };
  }
}

export async function pageGpuInfo(page) {
  return page.evaluate(() => {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (!gl) return { available: false, reason: 'WebGL unavailable in the benchmark page' };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      const vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      return { available: true, renderer, vendor, usage: 'unavailable' };
    } catch (err) {
      return { available: false, reason: `GPU query failed: ${err?.message ?? err}` };
    }
  });
}

export function hostTelemetryForRun(pageResults, hostSamples = []) {
  const runs = Array.isArray(pageResults?.runs) ? pageResults.runs : [];
  return runs.map((run) => {
    const start = Date.parse(run?.startedAt ?? '');
    const end = Date.parse(run?.finishedAt ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return { ...run, hostTelemetry: { available: false, reason: 'page did not expose per-run start/end timestamps' } };
    }
    const relevant = hostSamples.filter((sample) => {
      const at = Date.parse(sample?.at ?? '');
      return Number.isFinite(at) && at >= start && at <= end;
    });
    if (relevant.length < 2) {
      return { ...run, hostTelemetry: { available: false, reason: 'insufficient host samples inside run window', sampleCount: relevant.length } };
    }
    const first = relevant[0];
    const last = relevant[relevant.length - 1];
    const powerSamples = relevant
      .map((sample) => sample?.power)
      .filter((power) => power?.available && Number.isFinite(power.watts));
    return {
      ...run,
      hostTelemetry: {
        available: true,
        sampleCount: relevant.length,
        cpuUtilizationPercent: cpuUtilizationBetween(first, last),
        power: powerSamples.length > 0
          ? {
              available: true,
              unit: 'watts',
              averageWatts: +(powerSamples.reduce((sum, sample) => sum + sample.watts, 0) / powerSamples.length).toFixed(3),
              maxWatts: +Math.max(...powerSamples.map((sample) => sample.watts)).toFixed(3),
              sampleCount: powerSamples.length,
            }
          : { available: false, reason: 'no available power samples in run window' },
      },
    };
  });
}

export function buildCombined(pageResults, hostBefore, hostAfter, gpu, power, meta, hostSamples = [], mode = 'single') {
  if (!pageResults || !Array.isArray(pageResults.runs)) {
    return { ok: false, stage: 'page', error: 'window.__encodeBench did not expose a runs array', meta: { ...meta, power } };
  }
  const encode = { ...pageResults, runs: hostTelemetryForRun(pageResults, hostSamples) };
  return {
    ok: true,
    kind: mode === 'multi' ? 'p8-04-encode-bench-multi' : 'p8-04-encode-bench',
    schemaVersion: 1,
    meta: {
      ...meta,
      mode,
      host: {
        platform: hostAfter.platform,
        cpus: hostAfter.cpus,
        cpuModel: hostAfter.cpuModel,
        memoryGiB: hostAfter.memoryGiB,
        cpuUtilizationPercent: cpuUtilizationBetween(hostBefore, hostAfter),
        sampleCount: hostSamples.length,
      },
      gpu,
      power,
      limitations: mode === 'multi'
        ? [
            'Multi-stream budget: concurrent encoders inside one page; aggregate FPS is the sum of per-stream FPS, not a single-encoder ceiling.',
            'The page runs fixed 2x and 4x concurrency matrices; it does not tune concurrency to a target CPU/GPU budget.',
            'Per-run host telemetry is host-side sampling around page-reported run windows, not an in-process encoder measurement.',
            'Windows exposes no portable power API; power is unavailable unless a platform/hardware source provides it.',
            'powerEfficient is a MediaCapabilities hint, not a power measurement.',
            'No hardware-accelerated baseline is forced; the page reports what each preference did.',
            'No FPS/CPU numbers for other GPUs, mobile devices or server-side encoders.',
          ]
        : [
          'Single run on one machine; no multi-stream or concurrent-codec budget.',
          'Per-run host telemetry is host-side sampling around page-reported run windows, not an in-process encoder measurement.',
          'Windows exposes no portable power API; power is unavailable unless a platform/hardware source provides it.',
          'powerEfficient is a MediaCapabilities hint, not a power measurement.',
          'No hardware-accelerated baseline is forced; the page reports what each preference did.',
          'No FPS/CPU numbers for other GPUs, mobile devices or server-side encoders.',
        ],
    },
    encode,
  };
}

async function loadPlaywright() {
  const candidates = ['playwright', new URL('../../e2e/node_modules/playwright/index.mjs', import.meta.url).href];
  let last;
  for (const candidate of candidates) {
    try { return (await import(candidate)).chromium; }
    catch (err) { last = err; }
  }
  throw new Error(`Playwright not found (tried ${candidates.join(', ')}): ${last?.message ?? last}`);
}

export async function runHarness(opts = {}) {
  const startedAt = new Date();
  const hostBefore = hostSnapshot();
  let server;
  let browser;
  let page;
  let hostSamples = [];
  try {
    const chromium = await loadPlaywright();
    const html = readFileSync(PAGE, 'utf8');
    server = createServer((req, res) => {
      if (isHarnessPageRequest(req.url)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
      } else {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
      }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/${opts.multiStream ? '?multi=1' : ''}`;
    browser = await chromium.launch({
      headless: !opts.headed,
      ...(opts.executable ? { executablePath: resolve(opts.executable) } : {}),
      ...(opts.channel ? { channel: opts.channel } : {}),
    });
    page = await browser.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: opts.timeoutMs });
    const sampler = setInterval(() => {
      hostSamples.push({ at: new Date().toISOString(), ...hostSnapshot(), power: readPowerSample() });
    }, 250);
    try {
      await page.waitForFunction(
        opts.multiStream ? () => window.__encodeBenchMulti?.done === true : () => window.__encodeBench?.done === true,
        null,
        {
          timeout: opts.timeoutMs,
          // Poll from the Node side: the benchmark keeps the page main thread busy
          // with encoder work, so a requestAnimationFrame-driven poll can miss the
          // completion transition while the page is between frames.
          polling: 100,
        },
      );
    } finally {
      clearInterval(sampler);
    }
    const pageResults = await page.evaluate(selectBenchResults, opts.multiStream);
    if (opts.multiStream && (!pageResults || !Array.isArray(pageResults.runs) || pageResults.runs.length === 0)) {
      throw new Error('multi-stream page produced no encoder runs');
    }
    const gpu = await pageGpuInfo(page);
    const hostAfter = hostSnapshot();
    const power = readPowerSample();
    const combined = buildCombined(pageResults, hostBefore, hostAfter, gpu, power, {
      url,
      mode: opts.multiStream ? 'multi' : 'single',
      headless: !opts.headed,
      browser: { executablePath: opts.executable ?? null, channel: opts.channel ?? null, version: await browser.version(), headless: !opts.headed },
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      harness: 'encode-bench-harness.mjs',
      hostTelemetrySampleCount: hostSamples.length,
    }, hostSamples, opts.multiStream ? 'multi' : 'single');
    return { ok: true, ...combined, hostTelemetrySampleCount: hostSamples.length };
  } catch (err) {
    return {
      ok: false,
      stage: 'harness',
      error: String(err?.message ?? err),
      meta: { startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), harness: 'encode-bench-harness.mjs' },
      power: readPowerSample(),
      note: 'No benchmark result was produced; this is an infrastructure or run blocker, not a product defect.',
    };
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    // Browsers may keep HTTP keep-alive connections open. Closing the server
    // alone would wait for them and make a successful run look hung.
    server?.closeAllConnections?.();
    if (server) await new Promise((resolve) => server.close(() => resolve()));
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  let result;
  try {
    const opts = parseHarnessArgs(process.argv.slice(2));
    result = await runHarness(opts);
    if (opts.out) writeFileSync(resolve(opts.out), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  } catch (err) {
    result = { ok: false, stage: 'args', error: String(err?.message ?? err), power: readPowerSample() };
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 2;
}
