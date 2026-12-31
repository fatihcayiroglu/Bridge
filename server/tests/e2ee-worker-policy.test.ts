// The encrypted-conversations worker and its WebAssembly module get a policy of their own; nothing else does.
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { applyE2eeWorkerHeaders, E2EE_MODULE_FILE, E2EE_WORKER_CSP, E2EE_WORKER_FILE } from '../app/e2eeWorkerCsp';

const fakeRes = () => { const h: Record<string, string> = {}; return { h, setHeader: (k: string, v: string) => { h[k] = v; } }; };

describe('encrypted conversations worker policy', () => {
  test('only dist/js/e2ee-worker.js gets the worker policy, and its module is never cached apart from it', () => {
    const worker = fakeRes();
    expect(applyE2eeWorkerHeaders(worker as never, path.join('client', 'dist', 'js', E2EE_WORKER_FILE))).toBe(true);
    expect(worker.h).toEqual({ 'Content-Security-Policy': E2EE_WORKER_CSP, 'Cache-Control': 'no-cache' });
    const module = fakeRes();
    expect(applyE2eeWorkerHeaders(module as never, path.join('client', 'dist', 'js', E2EE_MODULE_FILE))).toBe(true);
    expect(module.h).toEqual({ 'Cache-Control': 'no-cache', 'Content-Type': 'application/wasm' });
    for (const other of ['client/dist/js/app-X.js', 'client/e2ee-worker.js', 'client/dist/js/e2ee-worker.js.map', 'client/dist/bridge-e2ee.wasm']) {
      const o = fakeRes();
      expect(applyE2eeWorkerHeaders(o as never, other)).toBe(false);
      expect(o.h).toEqual({});
    }
  });

  test('the policy allows WebAssembly compilation but no eval, no third party and no nested workers', () => {
    expect(E2EE_WORKER_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(E2EE_WORKER_CSP).not.toMatch(/'unsafe-eval'|'unsafe-inline'|https?:|\*|data:|blob:/);
    expect(E2EE_WORKER_CSP).toContain("default-src 'none'");
    expect(E2EE_WORKER_CSP).toContain("connect-src 'self'");
    expect(E2EE_WORKER_CSP).toContain("worker-src 'none'");
  });

  test('served from a static folder, the worker and the module carry it and the app keeps the document policy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-e2ee-static-'));
    try {
      fs.mkdirSync(path.join(dir, 'js'));
      fs.writeFileSync(path.join(dir, 'js', E2EE_WORKER_FILE), 'self.onmessage=()=>{}');
      fs.writeFileSync(path.join(dir, 'js', E2EE_MODULE_FILE), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
      fs.writeFileSync(path.join(dir, 'js', 'app.js'), '');
      const app = express();
      app.use((_req, res, next) => { res.setHeader('Content-Security-Policy', "default-src 'self'"); next(); });
      app.use(express.static(dir, { setHeaders: (res, file) => { applyE2eeWorkerHeaders(res, file); } }));
      const worker = await request(app).get(`/js/${E2EE_WORKER_FILE}`);
      expect(worker.headers['content-security-policy']).toBe(E2EE_WORKER_CSP);
      const module = await request(app).get(`/js/${E2EE_MODULE_FILE}`);
      expect(module.headers['content-type']).toBe('application/wasm');
      expect(module.headers['content-security-policy']).toBe("default-src 'self'");
      const page = await request(app).get('/js/app.js');
      expect(page.headers['content-security-policy']).toBe("default-src 'self'");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the app applies it to its static files', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'createApp.ts'), 'utf8');
    expect(source).toMatch(/applyE2eeWorkerHeaders\(res, filePath\)/);
  });
});
