// P8-03 / X-P8-C — capture a browser codec/SVC capability matrix from a local page.
//
// The page is the measurement. This harness serves it on loopback, waits for the
// result, samples host CPU/GPU identity/power around the run, and writes one JSON
// document. It does not exercise an SFU, a receiver, CPU load or quality.

import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cpuUtilizationBetween,
  hostSnapshot,
  pageGpuInfo,
  readPowerSample,
} from './encode-bench-harness.mjs';

const PAGE = fileURLToPath(new URL('./codec-matrix.html', import.meta.url));

export function parseMatrixArgs(argv) {
  const opts = { out: null, headed: false, timeoutMs: 180_000, executable: null, channel: null };
  for (const arg of argv) {
    if (arg === '--headed') { opts.headed = true; continue; }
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

export function summarizeMatrix(pageResults) {
  if (!pageResults || !Array.isArray(pageResults.rows) || pageResults.rows.length === 0) {
    return { ok: false, error: 'window.__codecMatrix did not expose a non-empty rows array' };
  }
  const malformed = pageResults.rows.filter((row) => !row || typeof row.id !== 'string' || typeof row.codec !== 'string').length;
  if (malformed > 0) return { ok: false, error: `${malformed} matrix row(s) lack id/codec` };

  const byCodec = new Map();
  let encodeSupported = 0;
  let decodeSupported = 0;
  let mediaEncodingSupported = 0;
  let mediaDecodingSupported = 0;
  let powerEfficientEncoding = 0;
  let svcRows = 0;

  for (const row of pageResults.rows) {
    const encode = row.encode?.supported === true;
    const decode = row.decode?.supported === true;
    const mediaEncode = row.mediaEncoding?.supported === true;
    const mediaDecode = row.mediaDecoding?.supported === true;
    if (encode) encodeSupported += 1;
    if (decode) decodeSupported += 1;
    if (mediaEncode) mediaEncodingSupported += 1;
    if (mediaDecode) mediaDecodingSupported += 1;
    if (row.mediaEncoding?.powerEfficient === true) powerEfficientEncoding += 1;
    if (row.mode !== 'none') svcRows += 1;

    const entry = byCodec.get(row.codec) ?? { codec: row.codec, rows: 0, encodeSupported: 0, decodeSupported: 0, mediaEncodingSupported: 0, mediaDecodingSupported: 0, powerEfficientEncoding: 0, svcRows: 0 };
    entry.rows += 1;
    if (encode) entry.encodeSupported += 1;
    if (decode) entry.decodeSupported += 1;
    if (mediaEncode) entry.mediaEncodingSupported += 1;
    if (mediaDecode) entry.mediaDecodingSupported += 1;
    if (row.mediaEncoding?.powerEfficient === true) entry.powerEfficientEncoding += 1;
    if (row.mode !== 'none') entry.svcRows += 1;
    byCodec.set(row.codec, entry);
  }

  return {
    ok: true,
    rows: pageResults.rows.length,
    malformed: 0,
    encodeSupported,
    decodeSupported,
    mediaEncodingSupported,
    mediaDecodingSupported,
    powerEfficientEncoding,
    svcRows,
    byCodec: [...byCodec.values()].sort((a, b) => a.codec.localeCompare(b.codec)),
  };
}

export function buildMatrixDocument(pageResults, hostBefore, hostAfter, gpu, power, meta) {
  const summary = summarizeMatrix(pageResults);
  if (!summary.ok) {
    return { ok: false, stage: 'page', error: summary.error, meta: { ...meta, power } };
  }
  return {
    ok: true,
    kind: 'p8-03-browser-matrix',
    schemaVersion: 1,
    meta: {
      ...meta,
      host: {
        platform: hostAfter.platform,
        cpus: hostAfter.cpus,
        cpuModel: hostAfter.cpuModel,
        memoryGiB: hostAfter.memoryGiB,
        cpuUtilizationPercent: cpuUtilizationBetween(hostBefore, hostAfter),
      },
      gpu,
      power,
      limitations: [
        'Browser capability queries only; no SFU, receiver, CPU load, quality or SVC behaviour is measured.',
        'scalabilityMode queries do not prove the SFU can select or forward the requested layers.',
        'Single engine/run on one machine; no mobile, other GPU or server-side encoder comparison.',
        'powerEfficient is a MediaCapabilities hint, not a power measurement.',
        'GPU usage is unavailable; only identity is reported.',
      ],
    },
    matrix: pageResults,
    summary,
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

export async function runMatrixHarness(opts = {}) {
  const startedAt = new Date();
  const hostBefore = hostSnapshot();
  let server;
  let browser;
  let page;
  try {
    const chromium = await loadPlaywright();
    const html = readFileSync(PAGE, 'utf8');
    server = createServer((req, res) => {
      if (req.url === '/' || req.url === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/`;
    browser = await chromium.launch({
      headless: !opts.headed,
      ...(opts.executable ? { executablePath: resolve(opts.executable) } : {}),
      ...(opts.channel ? { channel: opts.channel } : {}),
    });
    page = await browser.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: opts.timeoutMs });
    await page.waitForFunction(() => window.__codecMatrix !== undefined, null, { timeout: opts.timeoutMs });
    const pageResults = await page.evaluate(() => window.__codecMatrix);
    const gpu = await pageGpuInfo(page);
    const hostAfter = hostSnapshot();
    const power = readPowerSample();
    const combined = buildMatrixDocument(pageResults, hostBefore, hostAfter, gpu, power, {
      url,
      headless: !opts.headed,
      browser: { executablePath: opts.executable ?? null, channel: opts.channel ?? null, version: await browser.version(), headless: !opts.headed },
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      harness: 'codec-matrix-harness.mjs',
    });
    return { ok: true, ...combined };
  } catch (err) {
    return {
      ok: false,
      stage: 'harness',
      error: String(err?.message ?? err),
      meta: { startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), harness: 'codec-matrix-harness.mjs' },
      power: readPowerSample(),
      note: 'No matrix result was produced; this is an infrastructure or run blocker, not a product defect.',
    };
  } finally {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(() => resolve()));
  }
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  let result;
  try {
    const opts = parseMatrixArgs(process.argv.slice(2));
    result = await runMatrixHarness(opts);
    if (opts.out) writeFileSync(resolve(opts.out), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  } catch (err) {
    result = { ok: false, stage: 'args', error: String(err?.message ?? err), power: readPowerSample() };
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 2;
}
