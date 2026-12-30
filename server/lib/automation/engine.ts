// server/lib/automation/engine.ts — workflows of a community (directive D10-15, roadmap row C2).
//
// A workflow is one trigger and a tree of steps. This file holds what needs no database: reading a definition
// someone sent (validate), turning it into a flat program (compile) and running that program against effects
// the caller passes in (run). The runtime (runtime.ts) gives the effects real meaning; tests give them fakes.
//
//   * No step runs an operating-system command, loads code or opens a network address (rule D10-15-22): the
//     only actions are the closed list in ACTIONS, and each is something a member of the community could do.
//   * Budgets are part of the language: a definition has at most MAX_NODES steps and MAX_DEPTH levels of
//     branches; a run executes at most MAX_STEPS instructions and MAX_ACTIONS actions, and waits at most
//     MAX_DELAYS times, MAX_TOTAL_DELAY_MS in all. A run that reaches a limit stops with that limit's code.
//   * A delay ends a turn of the interpreter: the run keeps its program counter and variables and is resumed by
//     the worker, against the version of the workflow it started with.

export const TRIGGERS = ['message.created', 'member.joined', 'reaction.added', 'schedule', 'manual'] as const;
/** A step's channel that means: where the message or the reaction that started the run is. */
export const HERE = 'here';
export type TriggerType = typeof TRIGGERS[number];

export const ACTIONS = ['send_message', 'add_role', 'remove_role', 'react', 'log', 'add_task'] as const;
/** The longest title of a task a workflow adds (routes/channelPages.ts TASK_MAX). */
export const TASK_TITLE_MAX = 300;
export type ActionType = typeof ACTIONS[number];

export const OPERATORS = ['equals', 'not_equals', 'contains', 'starts_with', 'contains_any', 'greater', 'less', 'has_role', 'is_empty'] as const;
export type Operator = typeof OPERATORS[number];

export const MAX_NODES = 60;
export const MAX_DEPTH = 4;
export const MAX_STEPS = 200;
export const MAX_ACTIONS = 10;
export const MAX_DELAYS = 3;
export const MAX_DELAY_MS = 24 * 60 * 60_000;
export const MAX_TOTAL_DELAY_MS = 7 * 24 * 60 * 60_000;
export const MIN_SCHEDULE_MINUTES = 15;
export const MAX_TEXT = 2_000;
export const MAX_VARIABLES = 20;
export const MAX_VALUE = 500;
export const FORMAT = 'bridge.automation/1';

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const VAR = /^[a-z][a-z0-9_]{0,23}$/;
const EMOJI = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*|[A-Za-z0-9_]{2,32})$/u;

export interface Trigger {
  type: TriggerType;
  /** message.created / reaction.added: only these channels (none = every text channel). */
  channelIds?: string[];
  /** reaction.added: only this emoji. */
  emoji?: string;
  /** schedule: every N minutes (at least MIN_SCHEDULE_MINUTES), or once a day at HH:MM UTC. */
  everyMinutes?: number;
  dailyAt?: string;
}

export type Step =
  | { id: string; type: 'action'; action: ActionType; channelId?: string; text?: string; roleId?: string; emoji?: string }
  | { id: string; type: 'condition'; left: string; op: Operator; right?: string; then: Step[]; else: Step[] }
  | { id: string; type: 'set'; name: string; value: string }
  | { id: string; type: 'delay'; ms: number }
  | { id: string; type: 'stop' };

export interface Definition {
  trigger: Trigger;
  variables: Record<string, string>;
  steps: Step[];
}

export type Invalid = { ok: false; error: string; at?: string };
export type Valid = { ok: true; definition: Definition };

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length <= max ? v : null;
}

function readTrigger(raw: unknown): Trigger | Invalid {
  const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (!TRIGGERS.includes(t.type as TriggerType)) return { ok: false, error: 'TRIGGER_INVALID' };
  const out: Trigger = { type: t.type as TriggerType };
  if (t.channelIds != null) {
    if (!Array.isArray(t.channelIds) || t.channelIds.length > 20 || !t.channelIds.every((c) => typeof c === 'string' && /^[\w-]{1,64}$/.test(c))) {
      return { ok: false, error: 'TRIGGER_CHANNELS_INVALID' };
    }
    if (t.type !== 'message.created' && t.type !== 'reaction.added') return { ok: false, error: 'TRIGGER_CHANNELS_INVALID' };
    out.channelIds = [...new Set(t.channelIds as string[])];
  }
  if (t.type === 'reaction.added' && t.emoji != null) {
    if (typeof t.emoji !== 'string' || !EMOJI.test(t.emoji)) return { ok: false, error: 'TRIGGER_EMOJI_INVALID' };
    out.emoji = t.emoji;
  }
  if (t.type === 'schedule') {
    if (t.everyMinutes != null) {
      const n = Number(t.everyMinutes);
      if (!Number.isInteger(n) || n < MIN_SCHEDULE_MINUTES || n > 7 * 24 * 60) return { ok: false, error: 'SCHEDULE_INVALID' };
      out.everyMinutes = n;
    } else if (typeof t.dailyAt === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t.dailyAt)) {
      out.dailyAt = t.dailyAt;
    } else {
      return { ok: false, error: 'SCHEDULE_INVALID' };
    }
  }
  return out;
}

function readSteps(raw: unknown, depth: number, seen: Set<string>, count: { n: number }): Step[] | Invalid {
  if (!Array.isArray(raw)) return { ok: false, error: 'STEPS_INVALID' };
  if (depth > MAX_DEPTH) return { ok: false, error: 'TOO_DEEP' };
  const out: Step[] = [];
  for (const item of raw) {
    const s = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const id = str(s.id, 40);
    if (!id || !ID.test(id) || seen.has(id)) return { ok: false, error: 'STEP_ID_INVALID', at: id ?? undefined };
    seen.add(id);
    if (++count.n > MAX_NODES) return { ok: false, error: 'TOO_MANY_STEPS' };
    const bad = (error: string): Invalid => ({ ok: false, error, at: id });
    switch (s.type) {
      case 'action': {
        if (!ACTIONS.includes(s.action as ActionType)) return bad('ACTION_INVALID');
        const step: Step & { type: 'action' } = { id, type: 'action', action: s.action as ActionType };
        if (s.action === 'send_message' || s.action === 'log' || s.action === 'add_task') {
          const text = str(s.text, s.action === 'add_task' ? TASK_TITLE_MAX : MAX_TEXT);
          if (!text || !text.trim()) return bad('TEXT_INVALID');
          step.text = text;
          if (s.action === 'send_message' || s.action === 'add_task') {
            const channelId = str(s.channelId, 64);
            if (!channelId || !/^[\w-]+$/.test(channelId)) return bad('CHANNEL_INVALID');
            step.channelId = channelId;
          }
        } else if (s.action === 'add_role' || s.action === 'remove_role') {
          const roleId = str(s.roleId, 64);
          if (!roleId || !/^[\w-]+$/.test(roleId)) return bad('ROLE_INVALID');
          step.roleId = roleId;
        } else if (s.action === 'react') {
          if (typeof s.emoji !== 'string' || !EMOJI.test(s.emoji)) return bad('EMOJI_INVALID');
          step.emoji = s.emoji;
        }
        out.push(step);
        break;
      }
      case 'condition': {
        const left = str(s.left, MAX_VALUE);
        if (left == null || !left) return bad('CONDITION_INVALID');
        if (!OPERATORS.includes(s.op as Operator)) return bad('OPERATOR_INVALID');
        const right = s.right == null ? undefined : str(s.right, MAX_VALUE);
        if (right === null) return bad('CONDITION_INVALID');
        if (s.op !== 'is_empty' && right === undefined) return bad('CONDITION_INVALID');
        if ((s.op === 'greater' || s.op === 'less') && right !== undefined && !Number.isFinite(Number(right))) return bad('CONDITION_INVALID');
        const yes = readSteps(s.then ?? [], depth + 1, seen, count);
        if (!Array.isArray(yes)) return yes;
        const no = readSteps(s.else ?? [], depth + 1, seen, count);
        if (!Array.isArray(no)) return no;
        out.push({ id, type: 'condition', left, op: s.op as Operator, ...(right !== undefined ? { right } : {}), then: yes, else: no });
        break;
      }
      case 'set': {
        const name = str(s.name, 24);
        const value = str(s.value, MAX_VALUE);
        if (!name || !VAR.test(name) || value == null) return bad('VARIABLE_INVALID');
        out.push({ id, type: 'set', name, value });
        break;
      }
      case 'delay': {
        const ms = Number(s.ms);
        if (!Number.isInteger(ms) || ms < 1_000 || ms > MAX_DELAY_MS) return bad('DELAY_INVALID');
        out.push({ id, type: 'delay', ms });
        break;
      }
      case 'stop':
        out.push({ id, type: 'stop' });
        break;
      default:
        return bad('STEP_TYPE_INVALID');
    }
  }
  return out;
}

/** What someone sent, read into a definition the runtime may keep; anything else is refused with a code. */
export function validate(raw: unknown): Valid | Invalid {
  const d = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const trigger = readTrigger(d.trigger);
  if ('ok' in trigger) return trigger;
  const variables: Record<string, string> = {};
  if (d.variables != null) {
    if (typeof d.variables !== 'object' || Array.isArray(d.variables)) return { ok: false, error: 'VARIABLE_INVALID' };
    const entries = Object.entries(d.variables as Record<string, unknown>);
    if (entries.length > MAX_VARIABLES) return { ok: false, error: 'TOO_MANY_VARIABLES' };
    for (const [k, v] of entries) {
      if (!VAR.test(k) || typeof v !== 'string' || v.length > MAX_VALUE) return { ok: false, error: 'VARIABLE_INVALID', at: k };
      variables[k] = v;
    }
  }
  const steps = readSteps(d.steps ?? [], 1, new Set(), { n: 0 });
  if (!Array.isArray(steps)) return steps;
  if (steps.length === 0) return { ok: false, error: 'STEPS_REQUIRED' };
  let delays = 0;
  const walk = (list: Step[]): void => list.forEach((s) => {
    if (s.type === 'delay') delays++;
    if (s.type === 'condition') { walk(s.then); walk(s.else); }
  });
  walk(steps);
  // HERE: the channel the trigger came from, so a workflow answers where it was asked (a bot, D10-20-01).
  let here = false;
  const look = (list: Step[]): void => list.forEach((s) => {
    if (s.type === 'action' && s.channelId === HERE) here = true;
    if (s.type === 'condition') { look(s.then); look(s.else); }
  });
  look(steps);
  if (here && trigger.type !== 'message.created' && trigger.type !== 'reaction.added') return { ok: false, error: 'CHANNEL_HERE_INVALID' };
  // Each delay on a path can run once per run; more than MAX_DELAYS anywhere in the tree is refused outright.
  if (delays > MAX_DELAYS) return { ok: false, error: 'TOO_MANY_DELAYS' };
  return { ok: true, definition: { trigger, variables, steps } };
}

// ── Program ───────────────────────────────────────────────────────────────────

export type Instruction =
  | { op: 'action'; step: Extract<Step, { type: 'action' }> }
  | { op: 'test'; step: Extract<Step, { type: 'condition' }>; else: number }
  | { op: 'jump'; to: number }
  | { op: 'set'; step: Extract<Step, { type: 'set' }> }
  | { op: 'delay'; step: Extract<Step, { type: 'delay' }> }
  | { op: 'stop'; id: string };

/** The tree, flattened: a condition tests and jumps to its else part when false; its then part jumps past it. */
export function compile(steps: Step[]): Instruction[] {
  const out: Instruction[] = [];
  const emit = (list: Step[]): void => {
    for (const s of list) {
      if (s.type === 'condition') {
        const test = { op: 'test' as const, step: s, else: -1 };
        out.push(test);
        emit(s.then);
        const jump = { op: 'jump' as const, to: -1 };
        out.push(jump);
        test.else = out.length;
        emit(s.else);
        jump.to = out.length;
      } else if (s.type === 'action') out.push({ op: 'action', step: s });
      else if (s.type === 'set') out.push({ op: 'set', step: s });
      else if (s.type === 'delay') out.push({ op: 'delay', step: s });
      else out.push({ op: 'stop', id: s.id });
    }
  };
  emit(steps);
  return out;
}

// ── Values ────────────────────────────────────────────────────────────────────

export interface Context {
  /** What the trigger saw: never more than the names listed in FIELDS. */
  trigger: Record<string, string>;
  vars: Record<string, string>;
  /** The ids of the roles of the member the run is about. */
  roles: string[];
}

/** The names a template may use. A name that is not here stays as it was written. */
export const FIELDS = ['message.content', 'message.id', 'channel.id', 'member.id', 'member.name', 'reaction.emoji', 'server.name', 'now'] as const;

/** `{{member.name}}`, `{{var.count}}`: text from the trigger and the variables; nothing is evaluated. */
export function fill(template: string, ctx: Context): string {
  return template.replace(/\{\{\s*([a-z]+(?:\.[a-z_]+)?)\s*\}\}/g, (whole, name: string) => {
    if (name.startsWith('var.')) return ctx.vars[name.slice(4)] ?? '';
    if ((FIELDS as readonly string[]).includes(name)) return ctx.trigger[name] ?? '';
    return whole;
  }).slice(0, MAX_TEXT);
}

export function holds(step: Extract<Step, { type: 'condition' }>, ctx: Context): boolean {
  const left = fill(step.left, ctx);
  const right = step.right === undefined ? '' : fill(step.right, ctx);
  const l = left.toLocaleLowerCase('en');
  const r = right.toLocaleLowerCase('en');
  switch (step.op) {
    case 'equals': return l === r;
    case 'not_equals': return l !== r;
    case 'contains': return r !== '' && l.includes(r);
    case 'starts_with': return r !== '' && l.startsWith(r);
    case 'contains_any': return r.split(',').map((w) => w.trim()).filter(Boolean).some((w) => l.includes(w));
    case 'greater': return Number(left) > Number(right);
    case 'less': return Number(left) < Number(right);
    case 'has_role': return ctx.roles.includes(right);
    case 'is_empty': return left.trim() === '';
  }
}

// ── Running ───────────────────────────────────────────────────────────────────

export interface RunState {
  pc: number;
  vars: Record<string, string>;
  steps: number;
  actions: number;
  delays: number;
  waited: number;
}

export interface LogEntry {
  stepId: string;
  kind: 'action' | 'condition' | 'set' | 'delay' | 'stop' | 'limit' | 'error';
  ok: boolean;
  /** What happened, as a code and a short detail; never the text of a message. */
  detail: string;
  /** In a test, an action is described and not done. */
  test?: boolean;
}

export type Effects = (step: Extract<Step, { type: 'action' }>, text: string | undefined, ctx: Context) => Promise<{ ok: true; detail?: string } | { ok: false; code: string }>;

export type Outcome =
  | { status: 'done'; state: RunState; log: LogEntry[] }
  | { status: 'waiting'; state: RunState; log: LogEntry[]; resumeAt: number }
  | { status: 'failed'; state: RunState; log: LogEntry[]; code: string };

export function startState(definition: Definition): RunState {
  return { pc: 0, vars: { ...definition.variables }, steps: 0, actions: 0, delays: 0, waited: 0 };
}

/**
 * Runs from state.pc until the program ends, a delay starts, a limit is reached or an action fails.
 * In a test (`test: true`) no effect is called: each action is logged as what it would do.
 */
export async function run(program: Instruction[], state: RunState, ctx: Omit<Context, 'vars'>, effects: Effects, options: { test?: boolean; now?: number } = {}): Promise<Outcome> {
  const s: RunState = { ...state, vars: { ...state.vars } };
  const log: LogEntry[] = [];
  const now = options.now ?? Date.now();
  const context = (): Context => ({ ...ctx, vars: s.vars });
  while (s.pc < program.length) {
    if (++s.steps > MAX_STEPS) {
      log.push({ stepId: '-', kind: 'limit', ok: false, detail: 'STEP_LIMIT' });
      return { status: 'failed', state: s, log, code: 'STEP_LIMIT' };
    }
    const ins = program[s.pc];
    if (!ins) break;
    switch (ins.op) {
      case 'jump': s.pc = ins.to; continue;
      case 'stop':
        log.push({ stepId: ins.id, kind: 'stop', ok: true, detail: 'stopped' });
        return { status: 'done', state: { ...s, pc: program.length }, log };
      case 'set':
        s.vars[ins.step.name] = fill(ins.step.value, context()).slice(0, MAX_VALUE);
        log.push({ stepId: ins.step.id, kind: 'set', ok: true, detail: ins.step.name });
        s.pc++;
        continue;
      case 'test': {
        const yes = holds(ins.step, context());
        log.push({ stepId: ins.step.id, kind: 'condition', ok: true, detail: yes ? 'then' : 'else' });
        s.pc = yes ? s.pc + 1 : ins.else;
        continue;
      }
      case 'delay': {
        if (s.delays + 1 > MAX_DELAYS || s.waited + ins.step.ms > MAX_TOTAL_DELAY_MS) {
          log.push({ stepId: ins.step.id, kind: 'limit', ok: false, detail: 'DELAY_LIMIT' });
          return { status: 'failed', state: s, log, code: 'DELAY_LIMIT' };
        }
        s.delays++;
        s.waited += ins.step.ms;
        s.pc++;
        log.push({ stepId: ins.step.id, kind: 'delay', ok: true, detail: String(ins.step.ms), ...(options.test ? { test: true } : {}) });
        // A test does not wait: it says it would, and goes on.
        if (options.test) continue;
        return { status: 'waiting', state: s, log, resumeAt: now + ins.step.ms };
      }
      case 'action': {
        if (++s.actions > MAX_ACTIONS) {
          log.push({ stepId: ins.step.id, kind: 'limit', ok: false, detail: 'ACTION_LIMIT' });
          return { status: 'failed', state: s, log, code: 'ACTION_LIMIT' };
        }
        const text = ins.step.text === undefined ? undefined : fill(ins.step.text, context());
        if (options.test) {
          log.push({ stepId: ins.step.id, kind: 'action', ok: true, detail: ins.step.action, test: true });
          s.pc++;
          continue;
        }
        let result: Awaited<ReturnType<Effects>>;
        try {
          result = await effects(ins.step, text, context());
        } catch {
          result = { ok: false, code: 'ACTION_FAILED' };
        }
        if (!result.ok) {
          log.push({ stepId: ins.step.id, kind: 'error', ok: false, detail: result.code });
          return { status: 'failed', state: s, log, code: result.code };
        }
        log.push({ stepId: ins.step.id, kind: 'action', ok: true, detail: result.detail ?? ins.step.action });
        s.pc++;
        continue;
      }
    }
  }
  return { status: 'done', state: s, log };
}

// ── Schedules ─────────────────────────────────────────────────────────────────

/** When a scheduled workflow runs next, after `from`. */
export function nextScheduled(trigger: Trigger, from: number): number | null {
  if (trigger.type !== 'schedule') return null;
  if (trigger.everyMinutes) return from + trigger.everyMinutes * 60_000;
  if (!trigger.dailyAt) return null;
  const [h, m] = trigger.dailyAt.split(':').map(Number);
  const d = new Date(from);
  const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  return at > from ? at : at + 24 * 60 * 60_000;
}

// ── Import and export ─────────────────────────────────────────────────────────

export function exportDocument(name: string, definition: Definition): { format: string; name: string; definition: Definition } {
  return { format: FORMAT, name, definition };
}

export function importDocument(raw: unknown): { ok: true; name: string; definition: Definition } | Invalid {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (d.format !== FORMAT) return { ok: false, error: 'FORMAT_INVALID' };
  const name = typeof d.name === 'string' ? d.name.trim() : '';
  if (!name || name.length > 80) return { ok: false, error: 'NAME_INVALID' };
  const valid = validate(d.definition);
  if (!valid.ok) return valid;
  return { ok: true, name, definition: valid.definition };
}
