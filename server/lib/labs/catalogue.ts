// server/lib/labs/catalogue.ts — Bridge Labs (D10-24): every feature that can be switched off, and on which channel it is.
//
// The catalogue is code, reviewed like code: a feature is in Labs only where its code asks Labs whether it is on. A
// channel says how settled a feature is: `stable` is for everybody, `beta` for those who chose the beta channel (they
// can still leave one out), `experimental` for those who chose that channel AND turned the feature on after a warning.
//
// Rules this file keeps (validateCatalogue, checked when the server starts and by tests):
//   · no feature needs one that is less settled than itself (a stable feature never rests on an experiment);
//   · dependencies exist and go round in no circle;
//   · a security-sensitive feature is experimental and LOCKED: Labs never turns it on, for anybody. It needs its own
//     approval path and an operator switch (D10-24-11: experimental flags never bypass security or acceptance).

export const CHANNELS = ['stable', 'beta', 'experimental'] as const;
export type Channel = typeof CHANNELS[number];
export const channelRank = (c: Channel): number => CHANNELS.indexOf(c);
export const isChannel = (v: unknown): v is Channel => typeof v === 'string' && (CHANNELS as readonly string[]).includes(v);

export interface LabFeature {
  id: string;
  channel: Channel;
  /** Where the code that asks lives. */
  where: 'client' | 'server' | 'both';
  requires: readonly string[];
  /** An operator setting that must be `true` as well (process.env). */
  operatorSwitch?: string;
  /** Never turned on from Labs; see the header. */
  securitySensitive?: boolean;
  /** An operator may switch it off for everybody at once. */
  killable: boolean;
}

export const FEATURES: readonly LabFeature[] = Object.freeze([
  { id: 'automation', channel: 'stable', where: 'server', requires: [], killable: true },
  { id: 'spaces', channel: 'stable', where: 'client', requires: [], killable: true },
  { id: 'space-workflows', channel: 'stable', where: 'client', requires: ['spaces', 'automation'], killable: true },
  { id: 'quiet-summary', channel: 'stable', where: 'client', requires: [], killable: true },
  { id: 'live-captions', channel: 'stable', where: 'client', requires: [], killable: true },
  { id: 'status-intent', channel: 'stable', where: 'both', requires: [], killable: true },
  // The message client sends plain text (server/lib/e2e.ts): listed so that nobody can mistake it for something to try.
  { id: 'e2ee-messages', channel: 'experimental', where: 'both', requires: [], operatorSwitch: 'BRIDGE_E2EE_ENABLED', securitySensitive: true, killable: true },
] satisfies LabFeature[]);

export function validateCatalogue(list: readonly LabFeature[]): string[] {
  const problems: string[] = [];
  const byId = new Map<string, LabFeature>();
  for (const f of list) {
    if (!/^[a-z0-9-]{2,40}$/.test(f.id)) problems.push(`${f.id}: bad id`);
    if (byId.has(f.id)) problems.push(`${f.id}: listed twice`);
    byId.set(f.id, f);
    if (!isChannel(f.channel)) problems.push(`${f.id}: unknown channel`);
    if (f.securitySensitive && (f.channel !== 'experimental' || !f.operatorSwitch)) {
      problems.push(`${f.id}: a security-sensitive feature must be experimental and need an operator switch`);
    }
  }
  for (const f of list) {
    for (const need of f.requires) {
      const other = byId.get(need);
      if (!other) { problems.push(`${f.id}: needs unknown ${need}`); continue; }
      if (channelRank(other.channel) > channelRank(f.channel)) problems.push(`${f.id}: needs the less settled ${need}`);
      if (other.securitySensitive && !f.securitySensitive) problems.push(`${f.id}: rests on the security-sensitive ${need}`);
    }
  }
  // Circles: walk each feature's needs.
  const state = new Map<string, 'walking' | 'done'>();
  const walk = (id: string, path: string[]): void => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'walking') { problems.push(`circle: ${[...path, id].join(' → ')}`); return; }
    state.set(id, 'walking');
    for (const need of byId.get(id)?.requires ?? []) if (byId.has(need)) walk(need, [...path, id]);
    state.set(id, 'done');
  };
  for (const f of list) walk(f.id, []);
  return problems;
}

/** The features in an order where each comes after what it needs. Call only on a catalogue that validates. */
export function inOrder(list: readonly LabFeature[]): LabFeature[] {
  const byId = new Map(list.map((f) => [f.id, f]));
  const out: LabFeature[] = [];
  const seen = new Set<string>();
  const visit = (f: LabFeature): void => {
    if (seen.has(f.id)) return;
    seen.add(f.id);
    for (const need of f.requires) { const other = byId.get(need); if (other) visit(other); }
    out.push(f);
  };
  for (const f of list) visit(f);
  return out;
}

const problems = validateCatalogue(FEATURES);
if (problems.length) throw new Error(`Bridge Labs catalogue is invalid: ${problems.join('; ')}`);
