// server/db/region-failover.ts — the operator's tool for a regional failover (db/postgres/primaryFinder.ts).
//
//   DATABASE_URLS="eu=…,us=…" node dist/db/region-failover.js status
//   DATABASE_URLS="eu=…,us=…" node dist/db/region-failover.js promote us
//
// `promote` makes the standby of a region the primary. It refuses while a primary is still reachable on the
// highest timeline: promoting then would make two servers take writes. Only when that primary cannot be
// reached (a lost region) is the promotion done; the nodes follow by themselves within one check, and the old
// primary, if it comes back, is fenced by its lower timeline until it is rejoined as a standby (pg_rewind,
// scripts/regionlab/run.mjs shows the steps).
//
// `--even-if-reachable` promotes while the old primary still answers, for a planned switchover after its
// writes were stopped. The nodes then move to the higher timeline at once; it is the operator's decision.

import { Client } from 'pg';
import { choosePrimary, parseDatabaseUrls, probe, type Probe } from './postgres/primaryFinder';

function line(p: Probe): string {
  if (!p.reachable) return `${p.region}\tunreachable`;
  return p.standby
    ? `${p.region}\tstandby\tlag=${p.lagSeconds === null ? '?' : `${p.lagSeconds.toFixed(1)}s`}`
    : `${p.region}\tprimary\ttimeline=${p.timeline ?? '?'}`;
}

export async function main(argv: string[], env = process.env, out: (s: string) => void = console.log): Promise<number> {
  const endpoints = parseDatabaseUrls(env.DATABASE_URLS);
  if (!endpoints) { out('DATABASE_URLS is not set'); return 2; }
  const [command, target] = argv;
  const probes = await Promise.all(endpoints.map((e) => probe(e, 3_000)));
  for (const p of probes) out(line(p));
  const choice = choosePrimary(probes);
  out(choice.ok ? `writes go to ${choice.region} (timeline ${choice.timeline})` : `no server takes writes: ${choice.reason}`);
  if (command === 'status' || command === undefined) return choice.ok ? 0 : 1;
  if (command !== 'promote' || !target) { out('usage: region-failover.ts status | promote <region> [--even-if-reachable]'); return 2; }

  const standby = probes.find((p) => p.region === target);
  const endpoint = endpoints.find((e) => e.region === target);
  if (!standby || !endpoint) { out(`${target} is not in DATABASE_URLS`); return 2; }
  if (!standby.reachable) { out(`${target} cannot be reached; nothing was changed`); return 1; }
  if (!standby.standby) { out(`${target} is not a standby; nothing was changed`); return 1; }
  if (choice.ok && !argv.includes('--even-if-reachable')) {
    out(`${choice.region} still takes writes; promoting ${target} now would make two primaries. Nothing was changed.`);
    return 1;
  }
  const client = new Client({ connectionString: endpoint.url, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT pg_promote(true, 60) AS promoted');
    if (rows[0]?.promoted !== true) { out(`${target} did not finish its promotion within 60 s`); return 1; }
  } finally {
    await client.end();
  }
  const after = choosePrimary(await Promise.all(endpoints.map((e) => probe(e, 3_000))));
  out(after.ok ? `promoted: writes go to ${after.region} (timeline ${after.timeline})` : `promoted, but no server is chosen: ${after.reason}`);
  return after.ok && after.region === target ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
