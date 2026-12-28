// server/lib/incidents.ts — incidents, their updates and postmortems, and what the public status page shows
// (D10-39-01, -07, -08, -09). Pure: validation, the status of each part of the service, and the Atom feed.
//
// What is public is chosen here and nowhere else: an incident's title, how bad it is, which parts it touches, its
// updates and its postmortem, all written by staff for the public. No user, host, address, error text or figure of
// the installation is ever part of it, and nothing that a probe of the service found goes out in words: only one of
// four states per part.

export const SEVERITIES = ['minor', 'major', 'critical'] as const;
export type Severity = typeof SEVERITIES[number];

/** The stages of an incident, in the order they usually come. `resolved` closes it. */
export const STAGES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export type Stage = typeof STAGES[number];

/** The parts of the service a status page speaks of. */
export const PARTS = ['messaging', 'voice', 'media', 'sign-in'] as const;
export type Part = typeof PARTS[number];

/** What a part is doing now. `maintenance` only ever comes from an incident that says so. */
export type PartState = 'operational' | 'degraded' | 'outage' | 'maintenance';

export const TITLE_MAX = 120;
export const TEXT_MAX = 2000;
export const POSTMORTEM_MAX = 20_000;
export const UPDATES_MAX = 50;
/** How long a resolved incident stays on the public page. */
export const SHOWN_FOR_MS = 30 * 24 * 60 * 60 * 1000;

export interface IncidentUpdate { at: number; stage: Stage; text: string }

export interface Incident {
  id: string;
  title: string;
  severity: Severity;
  stage: Stage;
  parts: Part[];
  /** Planned work: the parts show `maintenance` rather than a fault while it lasts. */
  maintenance: boolean;
  updates: IncidentUpdate[];
  postmortem: string | null;
  startedAt: number;
  resolvedAt: number | null;
  updatedAt: number;
}

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);

/** Text a person wrote: trimmed, no control characters but line breaks, within its length. */
export function textOf(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim();
  return clean && clean.length <= max ? clean : null;
}

export const severityOf = (value: unknown): Severity | null => (isOneOf(SEVERITIES, value) ? value : null);
export const stageOf = (value: unknown): Stage | null => (isOneOf(STAGES, value) ? value : null);

/** One to four parts, each named once. */
export function partsOf(value: unknown): Part[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > PARTS.length) return null;
  const parts: Part[] = [];
  for (const one of value) {
    if (!isOneOf(PARTS, one) || parts.includes(one)) return null;
    parts.push(one);
  }
  return parts;
}

export type Opening =
  | { ok: true; title: string; severity: Severity; parts: Part[]; maintenance: boolean; text: string; stage: Stage }
  | { ok: false; field: 'title' | 'severity' | 'parts' | 'text' | 'stage' };

/** A new incident as staff write it. */
export function openingOf(body: Record<string, unknown>): Opening {
  const title = textOf(body.title, TITLE_MAX);
  if (!title) return { ok: false, field: 'title' };
  const severity = severityOf(body.severity);
  if (!severity) return { ok: false, field: 'severity' };
  const parts = partsOf(body.parts);
  if (!parts) return { ok: false, field: 'parts' };
  const text = textOf(body.text, TEXT_MAX);
  if (!text) return { ok: false, field: 'text' };
  const stage = body.stage === undefined ? 'investigating' : stageOf(body.stage);
  if (!stage || stage === 'resolved') return { ok: false, field: 'stage' };
  return { ok: true, title, severity, parts, maintenance: body.maintenance === true, text, stage };
}

/** How bad each severity is for a part it touches. */
const HARM: Record<Severity, PartState> = { minor: 'degraded', major: 'degraded', critical: 'outage' };
const RANK: Record<PartState, number> = { operational: 0, maintenance: 1, degraded: 2, outage: 3 };
const worse = (a: PartState, b: PartState): PartState => (RANK[b] > RANK[a] ? b : a);

/**
 * The state of each part: the worst of what the service's own checks found now and what open incidents say.
 * A check that failed is an outage of that part even before anybody writes an incident.
 */
export function partStates(found: Partial<Record<Part, boolean>>, open: readonly Incident[]): Record<Part, PartState> {
  const states = Object.fromEntries(PARTS.map((p) => [p, 'operational'])) as Record<Part, PartState>;
  for (const part of PARTS) if (found[part] === false) states[part] = 'outage';
  for (const incident of open) {
    if (incident.stage === 'resolved') continue;
    const said: PartState = incident.maintenance ? 'maintenance' : HARM[incident.severity];
    for (const part of incident.parts) states[part] = worse(states[part], said);
  }
  return states;
}

/** One word for the whole service: the worst part. */
export function overall(states: Record<Part, PartState>): PartState {
  return Object.values(states).reduce<PartState>((acc, s) => worse(acc, s), 'operational');
}

/** What the public sees of an incident. */
export function publicIncident(i: Incident): Incident {
  return {
    id: i.id, title: i.title, severity: i.severity, stage: i.stage, parts: [...i.parts], maintenance: i.maintenance,
    updates: i.updates.map((u) => ({ at: u.at, stage: u.stage, text: u.text })), postmortem: i.postmortem,
    startedAt: i.startedAt, resolvedAt: i.resolvedAt, updatedAt: i.updatedAt,
  };
}

/** Whether an incident still belongs on the public page. */
export const stillShown = (i: Incident, now = Date.now()): boolean =>
  i.stage !== 'resolved' || (i.resolvedAt !== null && now - i.resolvedAt <= SHOWN_FOR_MS);

const xml = (s: string): string => s
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/**
 * Incidents as an Atom feed, newest change first, so anybody can follow them in a feed reader without giving
 * Bridge an address. `base` is the installation's own public address, set by the operator (`INSTANCE_URL`); never
 * the Host of a request, which anybody can write. Without one, entries are named by their identifiers alone.
 */
export function atomFeed(incidents: readonly Incident[], base: string, now = Date.now()): string {
  const root = /^https?:\/\/[^\s]+$/i.test(base) ? base.replace(/\/+$/, '') : '';
  const self = root ? `${root}/api/status/incidents.atom` : 'urn:bridge:status:incidents';
  const entryId = (id: string): string => (root ? `${root}/api/status#incident-${id}` : `urn:uuid:${id}`);
  const sorted = [...incidents].sort((a, b) => b.updatedAt - a.updatedAt);
  const updated = new Date(sorted[0]?.updatedAt ?? now).toISOString();
  const entries = sorted.map((i) => {
    const lines = [...i.updates].sort((a, b) => b.at - a.at)
      .map((u) => `${new Date(u.at).toISOString()} · ${u.stage}\n${u.text}`);
    if (i.postmortem) lines.unshift(`Postmortem\n${i.postmortem}`);
    return [
      '  <entry>',
      `    <id>${xml(entryId(i.id))}</id>`,
      `    <title>${xml(`[${i.stage}] ${i.title}`)}</title>`,
      `    <updated>${new Date(i.updatedAt).toISOString()}</updated>`,
      `    <published>${new Date(i.startedAt).toISOString()}</published>`,
      ...i.parts.map((p) => `    <category term="${xml(p)}"/>`),
      `    <category term="${xml(i.severity)}"/>`,
      `    <content type="text">${xml(lines.join('\n\n'))}</content>`,
      '  </entry>',
    ].join('\n');
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${xml(self)}</id>`,
    '  <title>Bridge status: incidents</title>',
    ...(root ? [`  <link rel="self" href="${xml(self)}"/>`] : []),
    `  <updated>${updated}</updated>`,
    ...entries,
    '</feed>',
    '',
  ].join('\n');
}
