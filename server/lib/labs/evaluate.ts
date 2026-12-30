// server/lib/labs/evaluate.ts — whether a Labs feature is on for one person, and why (D10-24-01…05, -08, -11).
import { FEATURES, channelRank, inOrder, isChannel, type Channel, type LabFeature } from './catalogue';

export type Reason =
  | 'on'           // on
  | 'killed'       // an operator switched it off for everybody
  | 'operator'     // the operator setting it needs is not on
  | 'locked'       // security-sensitive: never on from Labs
  | 'channel'      // the person's channel is more settled than the feature
  | 'not_chosen'   // experimental and not turned on by the person
  | 'left_out'     // beta and left out by the person
  | 'dependency';  // something it needs is off

export interface Choice { channel: Channel; optIns: string[]; optOuts: string[] }
export interface State { on: boolean; reason: Reason; blockedBy?: string }

export const NO_CHOICE: Choice = Object.freeze({ channel: 'stable', optIns: [], optOuts: [] }) as Choice;
const MAX_IDS = 50;

/** A stored choice as far as it can be read; anything unknown goes. */
export function normalizeChoice(value: unknown): Choice {
  const v = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const known = new Set(FEATURES.map((f) => f.id));
  const ids = (x: unknown): string[] => Array.isArray(x)
    ? [...new Set(x.filter((i): i is string => typeof i === 'string' && known.has(i)))].slice(0, MAX_IDS) : [];
  return { channel: isChannel(v.channel) ? v.channel : 'stable', optIns: ids(v.optIns), optOuts: ids(v.optOuts) };
}

export interface Env { killed: ReadonlySet<string>; operator: (name: string) => boolean }

export function evaluate(choice: Choice, env: Env, list: readonly LabFeature[] = FEATURES): Record<string, State> {
  const out: Record<string, State> = {};
  for (const f of inOrder(list)) {
    const state = own(f, choice, env);
    out[f.id] = state;
    if (!state.on) continue;
    const off = f.requires.find((need) => !out[need]?.on);
    if (off) out[f.id] = { on: false, reason: 'dependency', blockedBy: off };
  }
  return out;
}

function own(f: LabFeature, choice: Choice, env: Env): State {
  if (env.killed.has(f.id)) return { on: false, reason: 'killed' };
  if (f.operatorSwitch && !env.operator(f.operatorSwitch)) return { on: false, reason: 'operator' };
  if (f.securitySensitive) return { on: false, reason: 'locked' };
  if (channelRank(choice.channel) < channelRank(f.channel)) return { on: false, reason: 'channel' };
  if (f.channel === 'experimental' && !choice.optIns.includes(f.id)) return { on: false, reason: 'not_chosen' };
  if (f.channel === 'beta' && choice.optOuts.includes(f.id)) return { on: false, reason: 'left_out' };
  return { on: true, reason: 'on' };
}

/** For server code that is on for everybody unless switched off: is the feature (and all it needs) not switched off? */
export function onForEverybody(id: string, env: Env, list: readonly LabFeature[] = FEATURES): boolean {
  const state = evaluate({ channel: 'stable', optIns: [], optOuts: [] }, env, list)[id];
  return Boolean(state?.on);
}
