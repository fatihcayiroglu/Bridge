// server/tests/automation-engine.test.ts — the workflow language (lib/automation/engine.ts, directive D10-15).
import {
  compile, exportDocument, fill, importDocument, MAX_ACTIONS, MAX_NODES, nextScheduled, run, startState, validate,
  type Definition, type Effects,
} from '../lib/automation/engine';

const def = (steps: unknown[], trigger: unknown = { type: 'manual' }, variables: unknown = {}) => ({ trigger, variables, steps });
const ok = (raw: unknown): Definition => {
  const v = validate(raw);
  if (!v.ok) throw new Error(`invalid: ${v.error} ${v.at ?? ''}`);
  return v.definition;
};
const send = (id: string, text = 'hi', channelId = 'c1') => ({ id, type: 'action', action: 'send_message', channelId, text });

function recorder(fail?: string): { effects: Effects; done: Array<{ action: string; text?: string }> } {
  const done: Array<{ action: string; text?: string }> = [];
  return {
    done,
    effects: async (step, text) => {
      if (fail && step.id === fail) return { ok: false, code: 'NO_PERMISSION' };
      done.push({ action: step.action, text });
      return { ok: true };
    },
  };
}

describe('validate', () => {
  it('reads a definition with every kind of step', () => {
    const d = ok(def([
      { id: 's1', type: 'set', name: 'greeting', value: 'Hello {{member.name}}' },
      { id: 'c1', type: 'condition', left: '{{message.content}}', op: 'contains', right: 'help', then: [send('a1', '{{var.greeting}}')], else: [{ id: 'x', type: 'stop' }] },
      { id: 'd1', type: 'delay', ms: 60_000 },
      { id: 'r1', type: 'action', action: 'add_role', roleId: 'role-1' },
      { id: 'e1', type: 'action', action: 'react', emoji: '👍' },
    ], { type: 'message.created', channelIds: ['c1'] }));
    expect(d.steps).toHaveLength(5);
    expect(d.trigger).toEqual({ type: 'message.created', channelIds: ['c1'] });
  });

  it('answers where it was asked only when a message or a reaction starts it, at any depth', () => {
    const here = { id: 'h', type: 'action', action: 'send_message', channelId: 'here', text: 'x' };
    for (const type of ['message.created', 'reaction.added']) expect(validate(def([here], { type })).ok).toBe(true);
    for (const trigger of [{ type: 'member.joined' }, { type: 'manual' }, { type: 'schedule', everyMinutes: 60 }]) {
      expect(validate(def([{ id: 'c', type: 'condition', left: 'a', op: 'equals', right: 'a', then: [], else: [here] }], trigger))).toEqual({ ok: false, error: 'CHANNEL_HERE_INVALID' });
    }
  });

  it('refuses each thing that is not part of the language, with a code and the step', () => {
    const cases: Array<[unknown, string]> = [
      [def([send('a')], { type: 'cron' }), 'TRIGGER_INVALID'],
      [def([]), 'STEPS_REQUIRED'],
      [def([{ id: 'a', type: 'action', action: 'run_command', text: 'rm -rf /' }]), 'ACTION_INVALID'],
      [def([{ id: 'a', type: 'action', action: 'http_request', text: 'https://x' }]), 'ACTION_INVALID'],
      [def([{ id: 'a', type: 'eval', code: '1' }]), 'STEP_TYPE_INVALID'],
      [def([send('a'), send('a')]), 'STEP_ID_INVALID'],
      [def([send('a', '   ')]), 'TEXT_INVALID'],
      [def([send('a', 'x'.repeat(2_001))]), 'TEXT_INVALID'],
      [def([{ id: 'd', type: 'delay', ms: 10 }]), 'DELAY_INVALID'],
      [def([{ id: 'd', type: 'delay', ms: 25 * 60 * 60_000 }]), 'DELAY_INVALID'],
      [def([{ id: 'c', type: 'condition', left: 'x', op: 'eval', right: '1', then: [], else: [] }]), 'OPERATOR_INVALID'],
      [def([{ id: 'c', type: 'condition', left: 'x', op: 'greater', right: 'ten', then: [], else: [] }]), 'CONDITION_INVALID'],
      [def([{ id: 's', type: 'set', name: 'Bad Name', value: 'x' }]), 'VARIABLE_INVALID'],
      [def([send('a')], { type: 'schedule', everyMinutes: 1 }), 'SCHEDULE_INVALID'],
      [def([send('a')], { type: 'schedule', dailyAt: '25:00' }), 'SCHEDULE_INVALID'],
      [def([send('a')], { type: 'member.joined', channelIds: ['c1'] }), 'TRIGGER_CHANNELS_INVALID'],
      [def([{ id: 'e', type: 'action', action: 'react', emoji: '<img src=x>' }]), 'EMOJI_INVALID'],
    ];
    for (const [raw, error] of cases) expect(validate(raw)).toMatchObject({ ok: false, error });
  });

  it('holds the budgets of a definition: steps, depth and delays', () => {
    const many = Array.from({ length: MAX_NODES + 1 }, (_, i) => send(`a${i}`));
    expect(validate(def(many))).toMatchObject({ ok: false, error: 'TOO_MANY_STEPS' });
    let nested: unknown[] = [send('leaf')];
    for (let i = 0; i < 5; i++) nested = [{ id: `c${i}`, type: 'condition', left: 'a', op: 'is_empty', then: nested, else: [] }];
    expect(validate(def(nested))).toMatchObject({ ok: false, error: 'TOO_DEEP' });
    const delays = [1, 2, 3, 4].map((i) => ({ id: `d${i}`, type: 'delay', ms: 1_000 }));
    expect(validate(def(delays))).toMatchObject({ ok: false, error: 'TOO_MANY_DELAYS' });
  });
});

describe('run', () => {
  it('takes the branch the condition says, with variables and the trigger filled into the text', async () => {
    const d = ok(def([
      { id: 's1', type: 'set', name: 'who', value: '{{member.name}}' },
      { id: 'c1', type: 'condition', left: '{{message.content}}', op: 'contains_any', right: 'help, rules', then: [send('yes', 'Hi {{var.who}}, see the rules')], else: [send('no', 'nothing')] },
      send('after', 'done'),
    ]));
    const r = recorder();
    const out = await run(compile(d.steps), startState(d), { trigger: { 'message.content': 'Where are the RULES?', 'member.name': 'Ada' }, roles: [] }, r.effects);
    expect(out.status).toBe('done');
    expect(r.done).toEqual([{ action: 'send_message', text: 'Hi Ada, see the rules' }, { action: 'send_message', text: 'done' }]);
    const r2 = recorder();
    await run(compile(d.steps), startState(d), { trigger: { 'message.content': 'hello', 'member.name': 'Ada' }, roles: [] }, r2.effects);
    expect(r2.done.map((x) => x.text)).toEqual(['nothing', 'done']);
  });

  it('a delay ends the turn; the run goes on from there when resumed', async () => {
    const d = ok(def([send('a', 'one'), { id: 'd', type: 'delay', ms: 5_000 }, send('b', 'two')]));
    const program = compile(d.steps);
    const r = recorder();
    const first = await run(program, startState(d), { trigger: {}, roles: [] }, r.effects, { now: 1_000 });
    expect(first).toMatchObject({ status: 'waiting', resumeAt: 6_000 });
    expect(r.done.map((x) => x.text)).toEqual(['one']);
    const second = await run(program, first.state, { trigger: {}, roles: [] }, r.effects);
    expect(second.status).toBe('done');
    expect(r.done.map((x) => x.text)).toEqual(['one', 'two']);
  });

  it('a test calls no effect and says what each action would do', async () => {
    const d = ok(def([send('a'), { id: 'd', type: 'delay', ms: 5_000 }, { id: 'r', type: 'action', action: 'add_role', roleId: 'x' }]));
    const r = recorder();
    const out = await run(compile(d.steps), startState(d), { trigger: {}, roles: [] }, r.effects, { test: true });
    expect(out.status).toBe('done');
    expect(r.done).toEqual([]);
    expect(out.log.filter((l) => l.test).map((l) => l.detail)).toEqual(['send_message', '5000', 'add_role']);
  });

  it('stops at the first action that fails, and says why', async () => {
    const d = ok(def([send('a'), send('b'), send('c')]));
    const r = recorder('b');
    const out = await run(compile(d.steps), startState(d), { trigger: {}, roles: [] }, r.effects);
    expect(out).toMatchObject({ status: 'failed', code: 'NO_PERMISSION' });
    expect(r.done).toHaveLength(1);
    const thrown = await run(compile(d.steps), startState(d), { trigger: {}, roles: [] }, async () => { throw new Error('db down'); });
    expect(thrown).toMatchObject({ status: 'failed', code: 'ACTION_FAILED' });
  });

  it('holds the action budget of a run', async () => {
    const d = ok(def(Array.from({ length: MAX_ACTIONS + 2 }, (_, i) => send(`a${i}`, `t${i}`))));
    const r = recorder();
    const out = await run(compile(d.steps), startState(d), { trigger: {}, roles: [] }, r.effects);
    expect(out).toMatchObject({ status: 'failed', code: 'ACTION_LIMIT' });
    expect(r.done).toHaveLength(MAX_ACTIONS);
  });

  it('stop ends the run; has_role reads the member\'s roles', async () => {
    const d = ok(def([{ id: 'c', type: 'condition', left: 'x', op: 'has_role', right: 'vip', then: [{ id: 's', type: 'stop' }], else: [] }, send('a')]));
    const r = recorder();
    await run(compile(d.steps), startState(d), { trigger: {}, roles: ['vip'] }, r.effects);
    expect(r.done).toEqual([]);
    await run(compile(d.steps), startState(d), { trigger: {}, roles: [] }, r.effects);
    expect(r.done).toHaveLength(1);
  });
});

describe('values, schedules and documents', () => {
  it('fills only the listed names and evaluates nothing', () => {
    const ctx = { trigger: { 'member.name': 'Ada', 'process.env': 'leak' }, vars: { n: '3' }, roles: [] };
    expect(fill('{{member.name}} {{var.n}} {{process.env}} {{constructor}} ${1+1}', ctx)).toBe('Ada 3 {{process.env}} {{constructor}} ${1+1}');
  });

  it('works out the next time of a schedule', () => {
    const at = Date.UTC(2026, 11, 28, 8, 0);
    expect(nextScheduled({ type: 'schedule', everyMinutes: 30 }, at)).toBe(at + 30 * 60_000);
    expect(nextScheduled({ type: 'schedule', dailyAt: '09:00' }, at)).toBe(Date.UTC(2026, 11, 28, 9, 0));
    expect(nextScheduled({ type: 'schedule', dailyAt: '07:00' }, at)).toBe(Date.UTC(2026, 11, 29, 7, 0));
    expect(nextScheduled({ type: 'manual' }, at)).toBeNull();
  });

  it('exports a document that imports again, and refuses another format', () => {
    const d = ok(def([send('a')]));
    const doc = exportDocument('Greeter', d);
    expect(importDocument(JSON.parse(JSON.stringify(doc)))).toEqual({ ok: true, name: 'Greeter', definition: d });
    expect(importDocument({ ...doc, format: 'other/1' })).toMatchObject({ ok: false, error: 'FORMAT_INVALID' });
    expect(importDocument({ ...doc, definition: def([{ id: 'x', type: 'action', action: 'shell' }]) })).toMatchObject({ ok: false, error: 'ACTION_INVALID' });
  });
});
