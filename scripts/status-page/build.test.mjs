// The status page made apart from the service (D10-39-01): it reads /api/status from outside, keeps a daily record,
// says "not answering" from that record when the installation is silent, and escapes every word a server sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dayShare, escapeHtml, main, parseTarget, probe, readStatus, recordProbe, renderPage } from './build.mjs';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const answer = (body, ok = true) => async () => ({ ok, json: async () => body });

test('targets are names with http(s) addresses and nothing else', () => {
  assert.deepEqual(parseTarget('Bridge=https://bridge.example/'), { name: 'Bridge', url: 'https://bridge.example' });
  assert.deepEqual(parseTarget(' EU = http://eu.example/base/ '), { name: 'EU', url: 'http://eu.example/base' });
  for (const bad of ['https://x.example', '=https://x.example', 'A=ftp://x.example', 'A=https://u:p@x.example', 'A=not a url']) {
    assert.equal(parseTarget(bad), null, bad);
  }
});

test('an answer keeps only what the page shows, with unknown words left out', () => {
  const read = readStatus({
    status: 'degraded', parts: { messaging: 'degraded', voice: 'exploded' }, incidentsKnown: true,
    incidents: [{ id: 'i1', title: 'Slow', severity: 'minor', stage: 'monitoring', parts: ['messaging', 'kernel'], updates: [{ at: 1, stage: 'nope', text: 'x' }], secret: 'no', startedAt: 5 }, { stage: 'other' }],
  });
  assert.equal(read.status, 'degraded');
  assert.deepEqual(read.parts, { messaging: 'degraded', voice: 'operational', media: 'operational', 'sign-in': 'operational' });
  assert.equal(read.incidents.length, 1);
  assert.deepEqual(read.incidents[0].parts, ['messaging']);
  assert.equal(read.incidents[0].updates[0].stage, 'investigating');
  assert.equal('secret' in read.incidents[0], false);
  assert.equal(readStatus(null), null);
  assert.equal(readStatus({ status: 'weird' }).status, 'operational');
});

test('a silent, failing or broken installation is not answering, and a probe never throws', async () => {
  const target = { name: 'A', url: 'https://a.example' };
  assert.equal((await probe(target, async () => { throw new Error('refused'); }, NOW)).reachable, false);
  assert.equal((await probe(target, answer({}, false), NOW)).reachable, false);
  assert.equal((await probe(target, async () => ({ ok: true, json: async () => 'text' }), NOW)).reachable, false);
  const fine = await probe(target, answer({ status: 'operational', parts: {} }), NOW);
  assert.equal(fine.reachable, true);
  assert.equal(fine.at, NOW);
  let asked = '';
  await probe(target, async (url) => { asked = url; return { ok: false }; });
  assert.equal(asked, 'https://a.example/api/status');
});

test('the daily record counts probes and working parts, and keeps the last days only', () => {
  let history = {};
  const up = { name: 'A', reachable: true, at: NOW, parts: { messaging: 'operational', voice: 'outage', media: 'maintenance', 'sign-in': 'degraded' } };
  history = recordProbe(history, up);
  history = recordProbe(history, { name: 'A', reachable: false, at: NOW + 1 });
  const [today] = history.A;
  assert.deepEqual(today, { day: '2026-12-28', probes: 2, up: 1, parts: { messaging: 1, voice: 0, media: 1, 'sign-in': 0 } });
  assert.equal(dayShare(today, 'messaging'), 0.5);
  assert.equal(dayShare(undefined, 'messaging'), null);
  for (let d = 1; d <= 5; d += 1) history = recordProbe(history, { ...up, at: NOW + d * DAY }, 3);
  assert.deepEqual(history.A.map((b) => b.day), ['2026-12-31', '2027-01-01', '2027-01-02']);
});

test('the page escapes everything a server says and loads nothing from elsewhere', () => {
  const results = [{
    name: 'Bridge <EU>', url: 'https://bridge.example', at: NOW, reachable: true, status: 'outage', incidentsKnown: true,
    parts: { messaging: 'outage', voice: 'operational', media: 'operational', 'sign-in': 'operational' },
    incidents: [{ id: 'i', title: '<script>alert(1)</script>', severity: 'critical', stage: 'resolved', maintenance: false, parts: ['messaging'],
      updates: [{ at: NOW - 1000, stage: 'investigating', text: 'Looking "into" it' }, { at: NOW, stage: 'resolved', text: 'Back' }], postmortem: 'A <b>disk</b>', startedAt: NOW - 1000, resolvedAt: NOW }],
  }, { name: 'Silent', url: 'https://silent.example', at: NOW, reachable: false }];
  const html = renderPage(results, recordProbe({}, results[0]), NOW, 3);
  assert.ok(!html.includes('<script'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('Bridge &lt;EU&gt;'));
  assert.ok(html.includes('A &lt;b&gt;disk&lt;/b&gt;'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(!/src="http|href="http[^"]*\.(css|js)/.test(html));
  assert.ok(html.includes('Not answering'));
  assert.ok(html.indexOf('Back') < html.indexOf('Looking &quot;into&quot; it'));
  assert.equal((html.match(/class="bar /g) ?? []).length, 2 * 4 * 3);
  assert.ok(html.includes('https://bridge.example/api/status/incidents.atom'));
  assert.equal(escapeHtml(`'&`), '&#39;&amp;');
  const empty = renderPage([{ ...results[0], incidents: [], incidentsKnown: false }], {}, NOW, 1);
  assert.ok(empty.includes('could not read its incidents'));
  assert.ok(renderPage([{ ...results[0], incidents: [] }], {}, NOW, 1).includes('No incidents in the last 30 days.'));
});

test('a run writes the page, the JSON and the record, and adds to an earlier record', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'status-page-'));
  try {
    await assert.rejects(main(['--out', out]), /--target/);
    await assert.rejects(main(['--target', 'bad', '--out', out]), /--target/);
    const results = await main(['--target', 'A=https://a.example', '--target', 'B=https://b.example', '--out', out, '--days', '7'],
      async (url) => (url.startsWith('https://a.') ? { ok: true, json: async () => ({ status: 'operational', parts: {} }) } : { ok: false }), NOW);
    assert.deepEqual(results.map((r) => r.reachable), [true, false]);
    await main(['--target', 'A=https://a.example', '--out', out], async () => { throw new Error('down'); }, NOW + 60_000);
    const record = JSON.parse(fs.readFileSync(path.join(out, 'history.json'), 'utf8'));
    assert.deepEqual([record.A[0].probes, record.A[0].up, record.B[0].up], [2, 1, 0]);
    assert.ok(fs.readFileSync(path.join(out, 'index.html'), 'utf8').startsWith('<!doctype html>'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'status.json'), 'utf8')).installations[0].reachable, false);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
