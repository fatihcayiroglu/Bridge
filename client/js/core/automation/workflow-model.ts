// client/js/core/automation/workflow-model.ts — the shape of a workflow on the client (server: lib/automation/engine.ts).
// Nothing here talks to the server; WorkflowsPanel.svelte does. What the editor makes is checked again there.

export type TriggerType = 'message.created' | 'member.joined' | 'reaction.added' | 'schedule' | 'manual';
export type ActionType = 'send_message' | 'add_role' | 'remove_role' | 'react' | 'log' | 'add_task';
export type Operator = 'equals' | 'not_equals' | 'contains' | 'starts_with' | 'contains_any' | 'greater' | 'less' | 'has_role' | 'is_empty';

export interface Trigger { type: TriggerType; channelIds?: string[]; emoji?: string; everyMinutes?: number; dailyAt?: string }
export type Step =
  | { id: string; type: 'action'; action: ActionType; channelId?: string; text?: string; roleId?: string; emoji?: string }
  | { id: string; type: 'condition'; left: string; op: Operator; right?: string; then: Step[]; else: Step[] }
  | { id: string; type: 'set'; name: string; value: string }
  | { id: string; type: 'delay'; ms: number }
  | { id: string; type: 'stop' };
export interface Definition { trigger: Trigger; variables: Record<string, string>; steps: Step[] }

export interface Workflow {
  id: string; name: string; version: number; definition: Definition; paused: boolean; pauseReason: string | null;
  failures: number; nextRunAt: number | null; updatedAt: number;
}
export interface LogEntry { stepId: string; kind: string; ok: boolean; detail: string; test?: boolean }
export interface RunView { id: string; status: string; code: string | null; log: LogEntry[]; test: boolean; startedAt?: number; resumeAt: number | null }

export const TRIGGERS: TriggerType[] = ['message.created', 'member.joined', 'reaction.added', 'schedule', 'manual'];
export const ACTIONS: ActionType[] = ['send_message', 'add_task', 'add_role', 'remove_role', 'react', 'log'];
export const OPERATORS: Operator[] = ['contains', 'contains_any', 'starts_with', 'equals', 'not_equals', 'greater', 'less', 'has_role', 'is_empty'];
/** What a text may use; the server fills in nothing else. */
export const FIELDS = ['message.content', 'member.name', 'member.id', 'channel.id', 'reaction.emoji', 'server.name', 'now'];
export const MAX_DEPTH = 4;

let counter = 0;
export function newId(): string {
  counter = (counter + 1) % 1e6;
  return `s${Date.now().toString(36)}${counter.toString(36)}`;
}

export function blankStep(type: Step['type']): Step {
  const id = newId();
  switch (type) {
    case 'action': return { id, type, action: 'send_message', channelId: '', text: '' };
    case 'condition': return { id, type, left: '{{message.content}}', op: 'contains', right: '', then: [], else: [] };
    case 'set': return { id, type, name: 'value', value: '' };
    case 'delay': return { id, type, ms: 10 * 60_000 };
    case 'stop': return { id, type };
  }
}

/** A deep copy with new ids, for a template or an imported document the person edits before saving. */
export function freshIds(steps: Step[]): Step[] {
  return steps.map((s) => (s.type === 'condition'
    ? { ...s, id: newId(), then: freshIds(s.then), else: freshIds(s.else) }
    : { ...s, id: newId() }) as Step);
}

export function blankDefinition(type: TriggerType = 'manual'): Definition {
  return { trigger: { type }, variables: {}, steps: [blankStep('action')] };
}

/** Moves the step at `i` by `by` places within its list, if it can. */
export function move(list: Step[], i: number, by: -1 | 1): Step[] {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/** A trigger made consistent before it is sent: only the fields of its kind. */
export function cleanTrigger(t: Trigger): Trigger {
  const out: Trigger = { type: t.type };
  if ((t.type === 'message.created' || t.type === 'reaction.added') && t.channelIds?.length) out.channelIds = [...t.channelIds];
  if (t.type === 'reaction.added' && t.emoji?.trim()) out.emoji = t.emoji.trim();
  if (t.type === 'schedule') {
    if (t.dailyAt) out.dailyAt = t.dailyAt;
    else out.everyMinutes = Math.max(15, Math.round(Number(t.everyMinutes) || 60));
  }
  return out;
}

export function countSteps(steps: Step[]): number {
  return steps.reduce((n, s) => n + 1 + (s.type === 'condition' ? countSteps(s.then) + countSteps(s.else) : 0), 0);
}

/** The minutes of a delay, for the field the person types in. */
export const minutesOf = (ms: number): number => Math.round(ms / 60_000);
export const msOfMinutes = (m: number): number => Math.min(Math.max(Math.round(m), 1), 24 * 60) * 60_000;
