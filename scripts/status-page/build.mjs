#!/usr/bin/env node
// scripts/status-page/build.mjs — Bridge's public status page, made apart from the service (D10-39-01).
//
// Run it on a machine that is NOT the Bridge server (a cron job, a scheduled CI job of another repository, any small
// host): it asks each installation for GET /api/status from outside, keeps a daily record of what it saw, and writes
// a static page and a JSON file that any static host can serve. When an installation does not answer, the page says
// so from its own record, which is the point of running it elsewhere.
//
//   node scripts/status-page/build.mjs --target "Bridge=https://bridge.example" --out ./site
//   (several --target are allowed; --history defaults to <out>/history.json; --days 90)
//
// The page has no script and loads nothing from elsewhere. Every word from a server is escaped.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PARTS = ['messaging', 'voice', 'media', 'sign-in'];
const STATES = new Set(['operational', 'degraded', 'outage', 'maintenance']);
const STAGES = new Set(['investigating', 'identified', 'monitoring', 'resolved']);
const TIMEOUT_MS = 10_000;

export const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** `Name=https://host` → { name, url } with an http(s) URL and no credentials, or null. */
export function parseTarget(text) {
  const at = String(text).indexOf('=');
  if (at < 1) return null;
  const name = String(text).slice(0, at).trim().slice(0, 60);
  let url;
  try { url = new URL(String(text).slice(at + 1).trim()); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !name) return null;
  return { name, url: url.origin + url.pathname.replace(/\/+$/, '') };
}

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/** What one answer of /api/status says, with nothing kept that the page does not show. */
export function readStatus(body) {
  if (!body || typeof body !== 'object') return null;
  const parts = {};
  for (const part of PARTS) {
    const state = body.parts?.[part];
    parts[part] = STATES.has(state) ? state : 'operational';
  }
  const status = STATES.has(body.status) ? body.status : 'operational';
  const incidents = (Array.isArray(body.incidents) ? body.incidents : []).slice(0, 50).flatMap((i) => {
    if (!i || typeof i !== 'object' || !STAGES.has(i.stage)) return [];
    return [{
      id: clip(i.id, 64), title: clip(i.title, 120), severity: clip(i.severity, 10), stage: i.stage,
      maintenance: i.maintenance === true, parts: (Array.isArray(i.parts) ? i.parts : []).filter((p) => PARTS.includes(p)),
      updates: (Array.isArray(i.updates) ? i.updates : []).slice(-50).map((u) => ({
        at: Number(u?.at) || 0, stage: STAGES.has(u?.stage) ? u.stage : 'investigating', text: clip(u?.text, 2000),
      })),
      postmortem: typeof i.postmortem === 'string' ? i.postmortem.slice(0, 20_000) : null,
      startedAt: Number(i.startedAt) || 0, resolvedAt: Number(i.resolvedAt) || null,
    }];
  });
  return { status, parts, incidents, incidentsKnown: body.incidentsKnown !== false };
}

/** Ask one installation. Never throws: an answer that is not one is "unreachable". */
export async function probe(target, fetchImpl = fetch, now = Date.now()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${target.url}/api/status`, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return { name: target.name, url: target.url, at: now, reachable: false };
    const read = readStatus(await res.json());
    return read ? { name: target.name, url: target.url, at: now, reachable: true, ...read } : { name: target.name, url: target.url, at: now, reachable: false };
  } catch {
    return { name: target.name, url: target.url, at: now, reachable: false };
  } finally { clearTimeout(timer); }
}

const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/** Add one probe to the daily record of its installation, keeping the last `days` days. */
export function recordProbe(history, result, days = 90) {
  const next = { ...(history && typeof history === 'object' ? history : {}) };
  const daysOf = Array.isArray(next[result.name]) ? [...next[result.name]] : [];
  const day = dayOf(result.at);
  let bucket = daysOf.find((d) => d.day === day);
  if (!bucket) { bucket = { day, probes: 0, up: 0, parts: Object.fromEntries(PARTS.map((p) => [p, 0])) }; daysOf.push(bucket); }
  else { bucket = { ...bucket, parts: { ...bucket.parts } }; daysOf[daysOf.findIndex((d) => d.day === day)] = bucket; }
  bucket.probes += 1;
  if (result.reachable) {
    bucket.up += 1;
    for (const p of PARTS) if (result.parts[p] === 'operational' || result.parts[p] === 'maintenance') bucket.parts[p] += 1;
  }
  daysOf.sort((a, b) => a.day.localeCompare(b.day));
  next[result.name] = daysOf.slice(-days);
  return next;
}

/** The share of probes of a day in which a part answered as working, or null for a day with none. */
export const dayShare = (bucket, part) => (bucket && bucket.probes ? bucket.parts[part] / bucket.probes : null);

const WORDS = {
  operational: 'Operational', degraded: 'Degraded', outage: 'Outage', maintenance: 'Maintenance', unreachable: 'Not answering',
  messaging: 'Messaging', voice: 'Voice and video', media: 'Files and media', 'sign-in': 'Signing in',
  investigating: 'Investigating', identified: 'Cause found', monitoring: 'Watching the fix', resolved: 'Resolved',
};

function bars(history, part, days, now) {
  const cells = [];
  for (let back = days - 1; back >= 0; back -= 1) {
    const day = dayOf(now - back * 86_400_000);
    const share = dayShare(history?.find((d) => d.day === day), part);
    const kind = share === null ? 'none' : share >= 0.999 ? 'up' : share >= 0.95 ? 'some' : 'down';
    const label = share === null ? `${day}: no record` : `${day}: ${(share * 100).toFixed(1)}%`;
    cells.push(`<span class="bar ${kind}" title="${escapeHtml(label)}"></span>`);
  }
  return `<div class="bars" role="img" aria-label="${escapeHtml(`${WORDS[part]}, the last ${days} days`)}">${cells.join('')}</div>`;
}

const iso = (at) => (at ? new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '');

/** The whole page. */
export function renderPage(results, history, now = Date.now(), days = 90) {
  const sections = results.map((r) => {
    const state = r.reachable ? r.status : 'unreachable';
    const parts = PARTS.map((p) => `<tr><th scope="row">${escapeHtml(WORDS[p])}</th><td class="s-${escapeHtml(r.reachable ? r.parts[p] : 'unreachable')}">${escapeHtml(WORDS[r.reachable ? r.parts[p] : 'unreachable'])}</td><td>${bars(history?.[r.name], p, days, now)}</td></tr>`).join('');
    const incidents = r.reachable && r.incidents.length ? r.incidents.map((i) => `
      <article class="incident">
        <h3>${escapeHtml(i.title)} <small>${escapeHtml(WORDS[i.stage])}${i.maintenance ? ' · maintenance' : ''}</small></h3>
        <p class="meta">${escapeHtml(i.parts.map((p) => WORDS[p]).join(', '))} · ${escapeHtml(iso(i.startedAt))}${i.resolvedAt ? ` → ${escapeHtml(iso(i.resolvedAt))}` : ''}</p>
        <ol>${[...i.updates].reverse().map((u) => `<li><span class="meta">${escapeHtml(iso(u.at))} · ${escapeHtml(WORDS[u.stage])}</span><br>${escapeHtml(u.text)}</li>`).join('')}</ol>
        ${i.postmortem ? `<details><summary>Postmortem</summary><p class="pm">${escapeHtml(i.postmortem)}</p></details>` : ''}
      </article>`).join('') : r.reachable && !r.incidentsKnown ? '<p class="meta">The installation could not read its incidents.</p>' : r.reachable ? '<p class="meta">No incidents in the last 30 days.</p>' : '';
    return `
    <section aria-labelledby="t-${escapeHtml(r.name)}">
      <h2 id="t-${escapeHtml(r.name)}">${escapeHtml(r.name)} <span class="s-${escapeHtml(state)}">${escapeHtml(WORDS[state])}</span></h2>
      <p class="meta">Checked ${escapeHtml(iso(r.at))} · <a href="${escapeHtml(`${r.url}/api/status/incidents.atom`)}">Incidents feed</a></p>
      <table><thead><tr><th scope="col">Part</th><th scope="col">Now</th><th scope="col">Last ${days} days</th></tr></thead><tbody>${parts}</tbody></table>
      ${incidents}
    </section>`;
  }).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Bridge status</title>
<style>
  body { margin: 0 auto; max-width: 860px; padding: 24px 16px; font: 15px/1.5 system-ui, sans-serif; color: #1d1f23; background: #fff; }
  @media (prefers-color-scheme: dark) { body { color: #e4e6eb; background: #16181c; } table th, table td { border-color: #33363d; } }
  h1 { font-size: 24px; } h2 { font-size: 19px; margin-top: 32px; } h3 { font-size: 16px; margin: 0 0 4px; }
  table { width: 100%; border-collapse: collapse; } th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #ddd; vertical-align: middle; }
  .meta { color: #6d6f78; font-size: 13px; margin: 2px 0; }
  .s-operational { color: #1a7f45; } .s-degraded, .s-maintenance { color: #9a6700; } .s-outage, .s-unreachable { color: #c0262d; }
  .bars { display: flex; gap: 1px; } .bar { flex: 1 1 0; height: 22px; min-width: 2px; border-radius: 1px; background: #c9ccd1; }
  .bar.up { background: #2f9e5b; } .bar.some { background: #d4a11e; } .bar.down { background: #d23c3c; }
  .incident { border-left: 4px solid #d4a11e; padding: 4px 12px; margin: 14px 0; } .pm { white-space: pre-wrap; }
  a { color: inherit; }
</style>
</head>
<body>
<h1>Bridge status</h1>
<p class="meta">This page is made apart from the service, from outside, at ${escapeHtml(iso(now))}.</p>
${sections}
</body>
</html>
`;
}

function argsOf(argv) {
  const out = { targets: [], out: 'status-site', history: null, days: 90 };
  for (let i = 0; i < argv.length; i += 1) {
    const [key, value] = [argv[i], argv[i + 1]];
    if (key === '--target') { out.targets.push(value); i += 1; }
    else if (key === '--out') { out.out = value; i += 1; }
    else if (key === '--history') { out.history = value; i += 1; }
    else if (key === '--days') { out.days = Math.max(1, Math.min(365, Number(value) || 90)); i += 1; }
  }
  return out;
}

export async function main(argv = process.argv.slice(2), fetchImpl = fetch, now = Date.now()) {
  const args = argsOf(argv);
  const targets = args.targets.map(parseTarget);
  if (!targets.length || targets.some((t) => !t)) throw new Error('Give at least one --target "Name=https://host"');
  const historyPath = args.history ?? path.join(args.out, 'history.json');
  let history = {};
  try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch { history = {}; }
  const results = [];
  for (const target of targets) {
    const result = await probe(target, fetchImpl, now);
    history = recordProbe(history, result, args.days);
    results.push(result);
  }
  fs.mkdirSync(args.out, { recursive: true });
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  fs.writeFileSync(historyPath, `${JSON.stringify(history)}\n`);
  fs.writeFileSync(path.join(args.out, 'status.json'), `${JSON.stringify({ at: now, installations: results }, null, 2)}\n`);
  fs.writeFileSync(path.join(args.out, 'index.html'), renderPage(results, history, now, args.days));
  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((results) => {
    for (const r of results) console.log(`${r.name}: ${r.reachable ? r.status : 'not answering'}`);
  }).catch((err) => { console.error(err.message); process.exitCode = 1; });
}
