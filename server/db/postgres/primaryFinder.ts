// server/db/postgres/primaryFinder.ts — which PostgreSQL server of several regions takes the writes.
//
// The owner's decision of 2026-12-27: multi-region architecture, replication, regional failover and recovery,
// proven on local multi-node environments and free CI (scripts/regionlab). A second physical region is not
// bought; its acceptance is an external blocker (docs/requirements/REGISTER.tsv D10-39-17/18).
//
// The design:
//   * DATABASE_URLS="eu=postgresql://…,us=postgresql://…" names one PostgreSQL server per region. They are one
//     cluster: a primary and streaming standbys (scripts/regionlab sets that up; any managed service can).
//     Without DATABASE_URLS nothing here runs and DATABASE_URL works exactly as before.
//   * Every node asks every server, every BRIDGE_DB_PRIMARY_CHECK_MS (2 s), what it is: primary or standby, the
//     cluster it belongs to (system identifier) and, for a primary, its timeline.
//   * The writes go to the primary with the HIGHEST timeline. A promotion raises the timeline, so an old primary
//     that comes back after a failover (on its old timeline) is never chosen again: it is fenced, and the
//     connections that a node still has to it are closed. It returns as a standby (pg_rewind).
//   * Refused, so that nothing is written in two places: servers of different clusters, or two primaries on
//     the same timeline. Then no server is chosen and every write fails until an operator acts.
//   * Promotion is an operator's decision (server/db/region-failover.ts), not a node's: a node that only
//     lost its own link to the primary must never promote. The nodes follow within one check.

import { Client } from 'pg';

export interface Endpoint { region: string; url: string }

export type Probe =
  | { region: string; reachable: false; error: string }
  | { region: string; reachable: true; standby: boolean; system: string; timeline: number | null; lagSeconds: number | null };

export type Choice =
  | { ok: true; region: string; timeline: number; fenced: string[] }
  | { ok: false; reason: 'no_primary' | 'system_mismatch' | 'split_brain'; regions: string[] };

const REGION = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** `eu=postgresql://…,us=postgresql://…`. Throws on anything else: a guessed endpoint could take writes. */
export function parseDatabaseUrls(raw: string | undefined): Endpoint[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const endpoints: Endpoint[] = [];
  for (const part of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf('=');
    const region = at > 0 ? part.slice(0, at).trim() : '';
    const url = at > 0 ? part.slice(at + 1).trim() : '';
    if (!REGION.test(region) || region.length > 32) throw new Error('DATABASE_URLS: every entry is region=postgresql://…');
    if (!/^postgres(?:ql)?:\/\/.+/.test(url)) throw new Error(`DATABASE_URLS: the entry of ${region} is not a PostgreSQL URL`);
    if (endpoints.some((e) => e.region === region)) throw new Error(`DATABASE_URLS: ${region} is named twice`);
    endpoints.push({ region, url });
  }
  if (endpoints.length < 2) throw new Error('DATABASE_URLS names at least two regions; with one, use DATABASE_URL');
  return endpoints;
}

/** The timeline of a primary, from the name of its current WAL file (the first eight hexadecimal digits). */
export function timelineOfWalFile(name: unknown): number | null {
  if (typeof name !== 'string' || !/^[0-9A-F]{24}$/.test(name)) return null;
  const timeline = Number.parseInt(name.slice(0, 8), 16);
  return Number.isSafeInteger(timeline) && timeline > 0 ? timeline : null;
}

/** The rule above, with nothing else in it: the same answers for the same probes on every node. */
export function choosePrimary(probes: Probe[]): Choice {
  const up = probes.filter((p): p is Extract<Probe, { reachable: true }> => p.reachable);
  const systems = new Set(up.map((p) => p.system));
  if (systems.size > 1) return { ok: false, reason: 'system_mismatch', regions: up.map((p) => p.region) };
  const primaries = up.filter((p) => !p.standby && p.timeline !== null);
  if (primaries.length === 0) return { ok: false, reason: 'no_primary', regions: [] };
  const highest = Math.max(...primaries.map((p) => p.timeline as number));
  const top = primaries.filter((p) => p.timeline === highest);
  const [chosen, ...others] = top;
  if (!chosen) return { ok: false, reason: 'no_primary', regions: [] };
  if (others.length > 0) return { ok: false, reason: 'split_brain', regions: top.map((p) => p.region) };
  return { ok: true, region: chosen.region, timeline: highest, fenced: primaries.filter((p) => p !== chosen).map((p) => p.region) };
}

const PROBE_SQL = `SELECT pg_is_in_recovery() AS standby,
  (SELECT system_identifier FROM pg_control_system())::text AS system,
  CASE WHEN pg_is_in_recovery() THEN NULL ELSE pg_walfile_name(pg_current_wal_lsn()) END AS wal,
  CASE WHEN pg_is_in_recovery()
       THEN CASE WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0
                 ELSE extract(epoch FROM now() - pg_last_xact_replay_timestamp()) END
       ELSE NULL END AS lag`;

export async function probe(endpoint: Endpoint, timeoutMs = 1_500): Promise<Probe> {
  const client = new Client({ connectionString: endpoint.url, connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs });
  client.on('error', () => { /* a lost probe connection is a failed probe, never a crash */ });
  try {
    await client.connect();
    const { rows } = await client.query(PROBE_SQL);
    const r = rows[0] as { standby: boolean; system: string; wal: string | null; lag: number | string | null };
    const lag = r.lag === null ? null : Number(r.lag);
    return {
      region: endpoint.region, reachable: true, standby: r.standby === true, system: String(r.system),
      timeline: r.standby ? null : timelineOfWalFile(r.wal),
      lagSeconds: lag !== null && Number.isFinite(lag) ? Math.max(0, lag) : null,
    };
  } catch (err) {
    return { region: endpoint.region, reachable: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

export interface Topology {
  regions: Array<{ region: string; role: 'primary' | 'standby' | 'fenced' | 'unreachable'; lagSeconds: number | null }>;
  writesTo: string | null;
  refusal: Exclude<Choice, { ok: true }>['reason'] | null;
  checkedAt: number | null;
}

/** Holds the last choice for one process. The pool asks it at every new connection. */
export class PrimaryFinder {
  private probes: Probe[] = [];
  private choice: Choice | null = null;
  private checkedAt: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(
    readonly endpoints: Endpoint[],
    private readonly onChange: (from: string | null, to: string | null, choice: Choice) => void = () => {},
    private readonly probeFn: (e: Endpoint) => Promise<Probe> = probe,
  ) {}

  /** The URL that takes writes now, or null: then no connection is made (fail closed). */
  writeUrl(): string | null {
    const c = this.choice;
    return c?.ok ? this.endpoints.find((e) => e.region === c.region)?.url ?? null : null;
  }

  writeRegion(): string | null { return this.choice?.ok ? this.choice.region : null; }

  async check(): Promise<Choice> {
    if (!this.running) {
      this.running = (async () => {
        const before = this.writeRegion();
        this.probes = await Promise.all(this.endpoints.map((e) => this.probeFn(e)));
        this.choice = choosePrimary(this.probes);
        this.checkedAt = Date.now();
        const after = this.writeRegion();
        if (before !== after) this.onChange(before, after, this.choice);
      })().finally(() => { this.running = null; });
    }
    await this.running;
    return this.choice as Choice;
  }

  start(intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.check(); }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  topology(): Topology {
    const c = this.choice;
    return {
      regions: this.endpoints.map(({ region }) => {
        const p = this.probes.find((x) => x.region === region);
        if (!p || !p.reachable) return { region, role: 'unreachable' as const, lagSeconds: null };
        if (p.standby) return { region, role: 'standby' as const, lagSeconds: p.lagSeconds };
        return { region, role: c?.ok && c.region === region ? 'primary' as const : 'fenced' as const, lagSeconds: null };
      }),
      writesTo: this.writeRegion(),
      refusal: c && !c.ok ? c.reason : null,
      checkedAt: this.checkedAt,
    };
  }
}
