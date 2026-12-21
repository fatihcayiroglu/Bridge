// Opt-in raw ICE capture (scripts/p2p-signaling/ice-capture.js) in REAL Chromium.
//
// Two peer connections on this machine connect over loopback (no STUN/TURN), so only
// host candidates exist. This proves the CAPTURE and the evidence store work in a real
// browser; it is NOT a P2P measurement (docs/P2P_SIGNALING_RUNNER_PROCEDURE.md).
// The page is served by route interception; the Bridge server is not used.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const P2P = path.resolve(__dirname, '../../scripts/p2p-signaling');
const CAPTURE = path.join(P2P, 'ice-capture.js');
const PAGE = 'http://p2p-capture.invalid/';
type Rec = Record<string, unknown> & { ev: string };
type StoreModule = {
  openEvidenceDir(base: string, runId: string): { dir: string; append(name: string, recs: Rec[]): string; seal(): { files: number; manifestSha256: string } };
  assertNoCredentials(r: unknown): void;
  summarize(recs: Rec[]): Record<string, Record<string, number> | number>;
};
// Native ESM import from this CommonJS-compiled spec.
const importEsm = new Function('p', 'return import(p)') as (p: string) => Promise<StoreModule>;

test.describe('P2P raw ICE capture (opt-in diagnostic, real Chromium)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ page }) => {
    await page.route(PAGE, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>p2p</title>' }));
  });

  test('disabled by default: without the flag the native RTCPeerConnection is untouched', async ({ page }) => {
    await page.addInitScript({ path: CAPTURE });
    await page.goto(PAGE);
    const state = await page.evaluate(() => ({
      raw: typeof (window as unknown as { __p2pRawIce?: unknown }).__p2pRawIce,
      native: /\[native code\]/.test(Function.prototype.toString.call(window.RTCPeerConnection)),
    }));
    expect(state).toEqual({ raw: 'undefined', native: true });
  });

  test('enabled: candidates, gathering, states and the selected pair are captured without SDP or ICE credentials', async ({ page }) => {
    await page.addInitScript(() => { (window as unknown as { __bridgeP2pDiag: unknown }).__bridgeP2pDiag = { rawIce: true, runId: 'e2e-loopback-01' }; });
    await page.addInitScript({ path: CAPTURE });
    await page.goto(PAGE);
    const out = await page.evaluate(async () => {
      const a = new RTCPeerConnection();
      const b = new RTCPeerConnection();
      a.onicecandidate = (e) => { if (e.candidate) void b.addIceCandidate(e.candidate); };
      b.onicecandidate = (e) => { if (e.candidate) void a.addIceCandidate(e.candidate); };
      const opened = new Promise<void>((resolve) => { b.ondatachannel = (e) => { e.channel.onopen = () => resolve(); }; });
      a.createDataChannel('probe');
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription!);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription!);
      await opened;
      const until = Date.now() + 10_000;
      while ((a.iceGatheringState !== 'complete' || b.iceGatheringState !== 'complete' || a.connectionState !== 'connected') && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      const raw = (window as unknown as { __p2pRawIce: { sampleSelectedPairs(): Promise<void>; drain(): unknown[] } }).__p2pRawIce;
      await raw.sampleSelectedPairs();
      // The values that must never appear in the capture.
      const secrets = [a.localDescription!.sdp, b.localDescription!.sdp]
        .flatMap((sdp) => [...sdp.matchAll(/a=ice-(?:ufrag|pwd):(\S+)/g)].map((m) => m[1]));
      const records = raw.drain();
      a.close(); b.close();
      return { records, secrets };
    });
    const recs = out.records as Rec[];
    const of = (ev: string) => recs.filter((r) => r.ev === ev);
    expect(of('pc-created')).toHaveLength(2);
    expect(of('local-candidate').length).toBeGreaterThan(0);
    for (const c of of('local-candidate')) {
      expect(c.type).toBe('host'); // no STUN/TURN in this test
      expect(['udp', 'tcp']).toContain(c.protocol);
      expect(typeof c.address).toBe('string');
      expect(typeof c.port).toBe('number');
      expect(typeof c.priority).toBe('number');
      // Chromium exposes the network-cost extension but not network-id (measured: Playwright
      // Chromium 1.63); networkId is null there. Interfaces are counted by host foundation.
      expect(typeof c.networkCost).toBe('number');
      expect(c.networkId === null || typeof c.networkId === 'number').toBe(true);
      expect(typeof c.foundation).toBe('string');
    }
    expect(of('remote-candidate').length).toBeGreaterThan(0);
    expect(of('remote-candidate').every((r) => r.unparsed !== true)).toBe(true);
    expect(of('gathering-complete')).toHaveLength(2);
    expect(of('connection-state').some((r) => r.state === 'connected')).toBe(true);
    expect(of('ice-state').some((r) => r.state === 'connected' || r.state === 'completed')).toBe(true);
    const pair = of('selected-pair').find((r) => (r.local as { type?: string } | null)?.type === 'host');
    expect(pair, 'a selected host/host pair from getStats').toBeTruthy();

    // No SDP, ICE ufrag/password or raw candidate line reached the records.
    expect(out.secrets.length).toBeGreaterThanOrEqual(4);
    const text = JSON.stringify(recs);
    for (const secret of out.secrets) expect(text.includes(secret), 'ICE ufrag/pwd captured').toBe(false);
    expect(text).not.toMatch(/a=ice-|v=0|candidate:/);

    // The records pass the evidence store's credential check, land in an owner-only
    // directory outside the repository, seal, and summarize without addresses.
    const store = await importEsm(path.join(P2P, 'evidence-store.mjs'));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-e2e-evidence-'));
    try {
      const ev = store.openEvidenceDir(base, 'e2e-loopback-01');
      const file = ev.append('client-loopback.jsonl', recs);
      expect(fs.statSync(ev.dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(ev.seal().files).toBe(1);
      const summary = store.summarize(recs);
      expect((summary.local as Record<string, number>)['host/udp'] ?? 0).toBeGreaterThan(0);
      const addresses = of('local-candidate').map((c) => String(c.address));
      const summaryText = JSON.stringify(summary);
      for (const addr of addresses) expect(summaryText.includes(addr)).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
