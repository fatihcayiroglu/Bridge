// What bringing the video back costs the sound (MEDIA-11, estimateRelease.ts).
//
//   node scripts/medialab/lib/audio-cost.mjs --on on1/report.json,on2/… --off off1/report.json,…
//
// One report is one lab run with the release on or off; the numbers of a run belong together, so runs are compared
// and not windows. Everything is printed, also what does not differ. This decides nothing about MEDIA-11.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const per = (part, whole) => (whole > 0 ? (part / whole) * 100 : null);
const round = (x, digits = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** digits) / 10 ** digits : null);

/** What one person heard, from samples about a second apart ({t, concealed, samples, audioBytes, lost, packets, probe}). */
export function heard(samples) {
  const steps = samples.slice(1).map((now, i) => {
    const before = samples[i];
    const d = (key) => now[key] - before[key];
    return { ms: d('t'), concealed: d('concealed'), samples: d('samples'), bytes: d('audioBytes'), lost: d('lost'), packets: d('packets'), probe: d('probe') };
  });
  // A counter that went back belongs to a stream that was replaced: that second says nothing.
  const good = steps.filter((s) => s.ms > 0 && s.samples > 0 && Object.values(s).every((x) => Number.isFinite(x) && x >= 0));
  const sum = (key) => good.reduce((n, s) => n + s[key], 0);
  return {
    seconds: round(sum('ms') / 1000, 1),
    unusable: steps.length - good.length,
    concealedPct: round(per(sum('concealed'), sum('samples'))),
    worstSecondPct: round(Math.max(...good.map((s) => per(s.concealed, s.samples)), 0)),
    badSeconds: good.filter((s) => per(s.concealed, s.samples) >= 10).length,
    lostPct: round(per(sum('lost'), sum('lost') + sum('packets'))),
    audioKbps: round((sum('bytes') * 8) / Math.max(1, sum('ms')), 1),
    probeKbps: round((sum('probe') * 8) / Math.max(1, sum('ms')), 1),
  };
}

/** Concealed sound of every second in percent, to lay beside the log of the server; null where nothing can be said. */
export const eachSecond = (samples) => samples.slice(1).map((now, i) => {
  const [concealed, all] = [now.concealed - samples[i].concealed, now.samples - samples[i].samples];
  return concealed >= 0 && all > 0 ? round(per(concealed, all), 0) : null;
});

export const median = (list) => {
  const s = list.filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
};

/** How often a random division of the runs differs at least as much as on and off do (two-sided, all divisions). */
export function chance(on, off) {
  const all = [...on, ...off];
  if (!on.length || !off.length || all.some((x) => !Number.isFinite(x)) || all.length > 20) return null;
  const mean = (list) => list.reduce((n, x) => n + x, 0) / list.length;
  const seen = Math.abs(mean(on) - mean(off)) - 1e-9;
  let as = 0; let of = 0;
  for (let mask = 0; mask < 2 ** all.length; mask++) {
    const left = all.filter((_, i) => mask & (1 << i));
    if (left.length !== on.length) continue;
    of++;
    if (Math.abs(mean(left) - mean(all.filter((_, i) => !(mask & (1 << i))))) >= seen) as++;
  }
  return round(as / of, 3);
}

export function windowsOf(report) {
  const entry = Object.entries(report?.measurements ?? {}).find(([key]) => key.endsWith('audiocost.windows'));
  const rows = entry?.[1]?.value;
  if (!Array.isArray(rows) || !rows.length) throw new Error('no audio-cost windows in this report');
  return rows;
}

const FIELDS = ['concealedPct', 'worstSecondPct', 'badSeconds', 'lostPct', 'audioKbps', 'probeKbps'];
export function compare(onReports, offReports) {
  const arms = { on: onReports.map(windowsOf), off: offReports.map(windowsOf) };
  for (const [arm, runs] of Object.entries(arms)) {
    if (runs.some((rows) => rows.some((r) => r.release !== arm))) throw new Error(`a report among "${arm}" was made otherwise`);
  }
  const names = [...new Set([...arms.on, ...arms.off].flat().map((r) => r.profile))];
  return names.flatMap((profile) => ['AtoB', 'BtoA'].flatMap((way) => FIELDS.map((field) => {
    const of = (runs) => runs.map((rows) => median(rows.filter((r) => r.profile === profile).map((r) => r[way]?.[field])));
    const on = of(arms.on); const off = of(arms.off);
    return { profile, way, field, on: median(on), off: median(off), runsOn: on, runsOff: off, chance: chance(on, off) };
  })));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = (name) => (process.argv[process.argv.indexOf(name) + 1] ?? '').split(',').filter(Boolean).map((f) => JSON.parse(readFileSync(f, 'utf8')));
  if (!process.argv.includes('--on') || !process.argv.includes('--off')) throw new Error('usage: --on a.json,b.json --off c.json,d.json');
  for (const r of compare(files('--on'), files('--off'))) {
    console.log(`${r.profile} ${r.way} ${r.field}: on ${r.on} [${r.runsOn.join(' ')}] off ${r.off} [${r.runsOff.join(' ')}] chance ${r.chance}`);
  }
}
