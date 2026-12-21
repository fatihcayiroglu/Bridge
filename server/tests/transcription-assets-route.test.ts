// P8-07 — the on-device transcription asset route serves ONLY the pinned manifest files, never anything else.
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { assetsAvailable, assetsDir, createTranscriptionAssetsRouter, defaultManifestPath, loadManifest } from '../routes/transcriptionAssets';
import { SERVER_ROOT } from '../lib/runtimePaths';

const manifest = {
  model: 'onnx-community/whisper-tiny',
  revision: 'rev1',
  files: [
    { path: 'models/whisper-tiny/config.json', size: 2, sha256: 'a'.repeat(64) },
    { path: 'models/whisper-tiny/onnx/encoder_model_quantized.onnx', size: 3, sha256: 'b'.repeat(64) },
    { path: 'ort/ort-wasm-simd-threaded.wasm', size: 4, sha256: 'c'.repeat(64) },
    { path: 'models/whisper-tiny/extra.bin', size: 1, sha256: 'd'.repeat(64) },
  ],
};

let dir: string;
function app(m = manifest, d = dir) {
  const a = express();
  a.use('/api/v1/transcription-assets', createTranscriptionAssetsRouter({ manifest: m, dir: d }));
  return a;
}
function write(rel: string, body: string) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-assets-'));
  write('models/whisper-tiny/config.json', '{}');
  write('models/whisper-tiny/onnx/encoder_model_quantized.onnx', 'abc');
  write('ort/ort-wasm-simd-threaded.wasm', 'wasm');
  write('models/whisper-tiny/extra.bin', 'x');
  write('secret.txt', 'do not serve');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('transcription asset route', () => {
  test('manifest reports availability, sizes and hashes and is never cached', async () => {
    const res = await request(app()).get('/api/v1/transcription-assets/manifest');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ available: true, model: manifest.model, revision: 'rev1', totalBytes: 10 });
    expect(res.body.files[2]).toEqual({ path: 'ort/ort-wasm-simd-threaded.wasm', size: 4, sha256: 'c'.repeat(64) });
  });

  test('manifest says unavailable when a file is missing or has the wrong size', async () => {
    fs.rmSync(path.join(dir, 'ort/ort-wasm-simd-threaded.wasm'));
    expect((await request(app()).get('/api/v1/transcription-assets/manifest')).body.available).toBe(false);
    write('ort/ort-wasm-simd-threaded.wasm', 'wrong-size');
    expect(assetsAvailable(manifest, dir)).toBe(false);
  });

  test('serves listed files with the right type, immutable caching and nosniff', async () => {
    const json = await request(app()).get('/api/v1/transcription-assets/models/whisper-tiny/config.json');
    expect(json.status).toBe(200);
    expect(json.headers['content-type']).toMatch(/^application\/json/);
    expect(json.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(json.headers['x-content-type-options']).toBe('nosniff');
    const wasm = await request(app()).get('/api/v1/transcription-assets/ort/ort-wasm-simd-threaded.wasm').buffer(true);
    expect(wasm.headers['content-type']).toBe('application/wasm');
    expect(wasm.headers['content-length']).toBe('4');
    const onnx = await request(app()).get('/api/v1/transcription-assets/models/whisper-tiny/onnx/encoder_model_quantized.onnx').buffer(true);
    expect(onnx.headers['content-type']).toBe('application/octet-stream');
    const other = await request(app()).get('/api/v1/transcription-assets/models/whisper-tiny/extra.bin').buffer(true);
    expect(other.headers['content-type']).toBe('application/octet-stream');
  });

  test('refuses anything outside the manifest: other files, traversal, encoded traversal, listings', async () => {
    for (const p of [
      'secret.txt', '../secret.txt', 'models/../secret.txt', '%2e%2e/secret.txt', 'models%2f..%2fsecret.txt',
      'models/', 'models/whisper-tiny/', 'MODELS/whisper-tiny/config.json', 'models/whisper-tiny/config.json.part-1',
    ]) {
      const res = await request(app()).get(`/api/v1/transcription-assets/${p}`);
      expect([400, 404]).toContain(res.status);
      expect(res.text).not.toContain('do not serve');
    }
  });

  test('a listed file that is missing or the wrong size is 404, not a partial body', async () => {
    fs.rmSync(path.join(dir, 'models/whisper-tiny/config.json'));
    expect((await request(app()).get('/api/v1/transcription-assets/models/whisper-tiny/config.json')).status).toBe(404);
    write('models/whisper-tiny/config.json', '{"x":1}');
    expect((await request(app()).get('/api/v1/transcription-assets/models/whisper-tiny/config.json')).status).toBe(404);
  });

  test('only GET is served', async () => {
    expect((await request(app()).post('/api/v1/transcription-assets/manifest')).status).toBe(404);
  });

  test('loadManifest accepts the shipped manifest and rejects unsafe paths', () => {
    const shipped = loadManifest();
    expect(shipped.model).toBe('onnx-community/whisper-tiny');
    expect(shipped.files.length).toBeGreaterThan(5);
    for (const bad of ['../x.json', '/abs.json', 'a/../b.json', 'a\\b.json']) {
      const f = path.join(dir, 'm.json');
      fs.writeFileSync(f, JSON.stringify({ model: 'm', revision: 'r', files: [{ path: bad, size: 1, sha256: '' }] }));
      expect(() => loadManifest(f)).toThrow(/unsafe asset path/);
    }
  });

  test('assetsDir honours TRANSCRIPTION_ASSETS_DIR and otherwise defaults next to the server', () => {
    expect(assetsDir({ TRANSCRIPTION_ASSETS_DIR: dir } as NodeJS.ProcessEnv)).toBe(path.resolve(dir));
    expect(assetsDir({} as NodeJS.ProcessEnv)).toMatch(/transcription-assets$/);
  });

  test('the default router reads the shipped manifest', async () => {
    const a = express();
    a.use('/t', createTranscriptionAssetsRouter({ dir }));
    const res = await request(a).get('/t/manifest');
    expect(res.status).toBe(200);
    expect(res.body.model).toBe('onnx-community/whisper-tiny');
    expect(res.body.available).toBe(false);
    expect(typeof createTranscriptionAssetsRouter()).toBe('function');
  });
});

describe('transcription asset paths and failure isolation', () => {
  test('manifest and asset dir resolve from the server root (the compiled server lives in dist/routes)', () => {
    expect(defaultManifestPath()).toBe(path.join(SERVER_ROOT, 'transcription-assets.manifest.json'));
    expect(defaultManifestPath(path.join('srv', 'server'))).toBe(path.join('srv', 'server', 'transcription-assets.manifest.json'));
    expect(assetsDir({} as NodeJS.ProcessEnv)).toBe(path.join(SERVER_ROOT, 'transcription-assets'));
    expect(fs.existsSync(defaultManifestPath())).toBe(true);
  });

  test('an unreadable manifest disables transcription instead of crashing the server', async () => {
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('ENOENT'); });
    const a = express();
    a.use('/t', createTranscriptionAssetsRouter({ dir }));
    spy.mockRestore();
    const m = await request(a).get('/t/manifest');
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ available: false, files: [] });
    expect((await request(a).get('/t/models/whisper-tiny/config.json')).status).toBe(404);
  });

  test('a manifest that is not an Error-shaped failure is handled too', async () => {
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw 'boom'; });
    const a = express();
    a.use('/t', createTranscriptionAssetsRouter({ dir }));
    spy.mockRestore();
    expect((await request(a).get('/t/manifest')).body.available).toBe(false);
  });
});

describe('transcription worker policy', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applyTranscriptionWorkerHeaders, TRANSCRIPTION_WORKER_CSP } = require('../app/transcriptionWorkerCsp');
  const fakeRes = () => { const h: Record<string, string> = {}; return { h, setHeader: (k: string, v: string) => { h[k] = v; } }; };

  test('only dist/js/transcription-worker.js gets the worker-scoped policy', () => {
    const r = fakeRes();
    expect(applyTranscriptionWorkerHeaders(r, path.join('client', 'dist', 'js', 'transcription-worker.js'))).toBe(true);
    expect(r.h['Content-Security-Policy']).toBe(TRANSCRIPTION_WORKER_CSP);
    expect(r.h['Cache-Control']).toBe('no-cache');
    for (const other of ['client/dist/js/app-X.js', 'client/transcription-worker.js', 'client/dist/js/transcription-worker.js.map']) {
      const o = fakeRes();
      expect(applyTranscriptionWorkerHeaders(o, other)).toBe(false);
      expect(o.h).toEqual({});
    }
  });

  test('the policy allows WebAssembly compilation but no eval, no third party and no nested workers', () => {
    expect(TRANSCRIPTION_WORKER_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(TRANSCRIPTION_WORKER_CSP).not.toMatch(/'unsafe-eval'|'unsafe-inline'|https?:|\*/);
    expect(TRANSCRIPTION_WORKER_CSP).toContain("connect-src 'self'");
    expect(TRANSCRIPTION_WORKER_CSP).toContain("worker-src 'none'");
  });
});
