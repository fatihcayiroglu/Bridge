// server/tests/automation-engine-rules.test.ts — every refusal of lib/automation/engine.ts's language, each condition,
// the limits of a run, schedules, and import and export (directive D10-15). The common paths are in
// tests/automation-engine.test.ts.
import {
  FORMAT, MAX_ACTIONS, MAX_DELAYS, MAX_DEPTH, MAX_NODES, MAX_STEPS, MAX_VARIABLES, MAX_VALUE, compile, exportDocument, holds, importDocument, nextScheduled,
  run, startState, validate,
} from '../lib/automation/engine';

const log = (id = 'l') => ({ id, type: 'action', action: 'log', text: 'x' });
const errorOf = (raw: unknown) => { const v = validate(raw); return v.ok ? null : [v.error, v.at]; };
const def = (steps: unknown[], trigger: unknown = { type: 'manual' }, variables: unknown = {}) => ({ trigger, variables, steps });

describe('what a trigger may be', () => {
  it.each([
    [{ type: 'when-i-say' }, 'TRIGGER_INVALID'],
    [null, 'TRIGGER_INVALID'],
    [{ type: 'message.created', channelIds: 'c1' }, 'TRIGGER_CHANNELS_INVALID'],
    [{ type: 'message.created', channelIds: Array.from({ length: 21 }, (_, i) => `c${i}`) }, 'TRIGGER_CHANNELS_INVALID'],
    [{ type: 'message.created', channelIds: ['bad channel'] }, 'TRIGGER_CHANNELS_INVALID'],
    [{ type: 'message.created', channelIds: [5] }, 'TRIGGER_CHANNELS_INVALID'],
    [{ type: 'member.joined', channelIds: ['c1'] }, 'TRIGGER_CHANNELS_INVALID'],
    [{ type: 'reaction.added', emoji: 5 }, 'TRIGGER_EMOJI_INVALID'],
    [{ type: 'reaction.added', emoji: 'a' }, 'TRIGGER_EMOJI_INVALID'],
    [{ type: 'schedule', everyMinutes: 'often' }, 'SCHEDULE_INVALID'],
    [{ type: 'schedule', everyMinutes: 7 * 24 * 60 + 1 }, 'SCHEDULE_INVALID'],
    [{ type: 'schedule' }, 'SCHEDULE_INVALID'],
    [{ type: 'schedule', dailyAt: 9 }, 'SCHEDULE_INVALID'],
  ])('%j is refused with %s', (trigger, code) => {
    expect(errorOf(def([log()], trigger))![0]).toBe(code);
  });

  it('keeps each channel once, and an emoji for reactions', () => {
    const v = validate(def([log()], { type: 'reaction.added', channelIds: ['c1', 'c1', 'c2'], emoji: '👍' }));
    expect(v.ok && v.definition.trigger).toEqual({ type: 'reaction.added', channelIds: ['c1', 'c2'], emoji: '👍' });
    const named = validate(def([log()], { type: 'reaction.added', emoji: 'party_parrot' }));
    expect(named.ok && named.definition.trigger.emoji).toBe('party_parrot');
  });
});

describe('what the steps may be', () => {
  const action = (over: Record<string, unknown>) => ({ id: 'a', type: 'action', ...over });
  it.each([
    [[action({ action: 'delete_server' })], 'ACTION_INVALID'],
    [[action({ action: 'log', text: '  ' })], 'TEXT_INVALID'],
    [[action({ action: 'log', text: 5 })], 'TEXT_INVALID'],
    [[action({ action: 'send_message', text: 'x' })], 'CHANNEL_INVALID'],
    [[action({ action: 'add_task', text: 'x', channelId: 'a b' })], 'CHANNEL_INVALID'],
    [[action({ action: 'add_role' })], 'ROLE_INVALID'],
    [[action({ action: 'remove_role', roleId: 'a b' })], 'ROLE_INVALID'],
    [[action({ action: 'react', emoji: 'x y' })], 'EMOJI_INVALID'],
    [[action({ action: 'react', emoji: 7 })], 'EMOJI_INVALID'],
    [[{ id: 'c', type: 'condition', op: 'equals', right: 'x' }], 'CONDITION_INVALID'],
    [[{ id: 'c', type: 'condition', left: 'x', op: 'like', right: 'x' }], 'OPERATOR_INVALID'],
    [[{ id: 'c', type: 'condition', left: 'x', op: 'equals', right: 5 }], 'CONDITION_INVALID'],
    [[{ id: 'c', type: 'condition', left: 'x', op: 'equals' }], 'CONDITION_INVALID'],
    [[{ id: 'c', type: 'condition', left: 'x', op: 'greater', right: 'many' }], 'CONDITION_INVALID'],
    [[{ id: 'c', type: 'condition', left: 'x', op: 'equals', right: 'x', then: 'no' }], 'STEPS_INVALID'],
    [[{ id: 'c', type: 'condition', left: 'x', op: 'equals', right: 'x', else: [{ id: 'z', type: 'jump' }] }], 'STEP_TYPE_INVALID'],
    [[{ id: 's', type: 'set', name: 'Bad', value: 'x' }], 'VARIABLE_INVALID'],
    [[{ id: 's', type: 'set', name: 'count', value: 5 }], 'VARIABLE_INVALID'],
    [[{ id: 'd', type: 'delay', ms: 10 }], 'DELAY_INVALID'],
    [[{ id: 'd', type: 'delay', ms: 25 * 60 * 60_000 }], 'DELAY_INVALID'],
    [[{ id: 'bad id!', type: 'stop' }], 'STEP_ID_INVALID'],
    [[null], 'STEP_ID_INVALID'],
    [[log('a'), log('a')], 'STEP_ID_INVALID'],
    [[], 'STEPS_REQUIRED'],
  ])('%j is refused with %s', (steps, code) => {
    expect(errorOf(def(steps))![0]).toBe(code);
  });

  it('refuses steps that are not a list, nesting too deep, and too many steps', () => {
    expect(errorOf({ trigger: { type: 'manual' }, steps: 'x' })![0]).toBe('STEPS_INVALID');
    let nested: unknown[] = [log('leaf')];
    for (let i = 0; i <= MAX_DEPTH; i++) nested = [{ id: `c${i}`, type: 'condition', left: 'a', op: 'is_empty', then: nested }];
    expect(errorOf(def(nested))![0]).toBe('TOO_DEEP');
    expect(errorOf(def(Array.from({ length: MAX_NODES + 1 }, (_, i) => log(`l${i}`))))![0]).toBe('TOO_MANY_STEPS');
  });

  it('refuses variables that cannot be, and too many', () => {
    expect(errorOf(def([log()], { type: 'manual' }, ['x']))![0]).toBe('VARIABLE_INVALID');
    expect(errorOf(def([log()], { type: 'manual' }, 'x'))![0]).toBe('VARIABLE_INVALID');
    expect(errorOf(def([log()], { type: 'manual' }, { Bad: 'x' }))).toEqual(['VARIABLE_INVALID', 'Bad']);
    expect(errorOf(def([log()], { type: 'manual' }, { ok: 5 }))).toEqual(['VARIABLE_INVALID', 'ok']);
    expect(errorOf(def([log()], { type: 'manual' }, { ok: 'x'.repeat(MAX_VALUE + 1) }))).toEqual(['VARIABLE_INVALID', 'ok']);
    const many = Object.fromEntries(Array.from({ length: MAX_VARIABLES + 1 }, (_, i) => [`v${i}`, 'x']));
    expect(errorOf(def([log()], { type: 'manual' }, many))![0]).toBe('TOO_MANY_VARIABLES');
    expect(validate({ trigger: { type: 'manual' }, steps: [log()] }).ok).toBe(true);
    expect(errorOf([1])![0]).toBe('TRIGGER_INVALID');
  });

  it('answers where it was asked only for a message or a reaction, also inside a condition', () => {
    const here = { id: 'h', type: 'action', action: 'send_message', channelId: 'here', text: 'x' };
    expect(errorOf(def([{ id: 'c', type: 'condition', left: 'a', op: 'is_empty', else: [here] }], { type: 'member.joined' }))![0]).toBe('CHANNEL_HERE_INVALID');
    expect(validate(def([here], { type: 'reaction.added' })).ok).toBe(true);
  });

  it('counts the delays on every path', () => {
    const delays = Array.from({ length: MAX_DELAYS + 1 }, (_, i) => ({ id: `d${i}`, type: 'delay', ms: 1_000 }));
    expect(errorOf(def([{ id: 'c', type: 'condition', left: 'a', op: 'is_empty', then: delays.slice(0, 2), else: delays.slice(2) }]))![0]).toBe('TOO_MANY_DELAYS');
  });
});

describe('each condition', () => {
  const ctx = { trigger: { 'message.content': 'Hello World', 'member.name': 'Ada' }, roles: ['r1'], vars: { count: '3', blank: ' ' } };
  const c = (op: string, left: string, right?: string) => ({ id: 'c', type: 'condition' as const, op: op as never, left, ...(right !== undefined ? { right } : {}), then: [], else: [] });
  it.each([
    ['equals', '{{member.name}}', 'ada', true], ['not_equals', '{{member.name}}', 'ada', false],
    ['contains', '{{message.content}}', 'world', true], ['contains', '{{message.content}}', '', false],
    ['starts_with', '{{message.content}}', 'hello', true], ['starts_with', '{{message.content}}', '', false],
    ['contains_any', '{{message.content}}', 'cat, world ,', true], ['contains_any', '{{message.content}}', ' , ', false],
    ['greater', '{{var.count}}', '2', true], ['less', '{{var.count}}', '2', false],
    ['has_role', 'x', 'r1', true], ['has_role', 'x', 'r2', false],
    ['is_empty', '{{var.blank}}', undefined, true], ['is_empty', '{{var.missing}}{{nope.x}}', undefined, false],
  ])('%s %s %s', (op, left, right, expected) => {
    expect(holds(c(op, left, right), ctx)).toBe(expected);
  });
});

describe('running', () => {
  const effects = jest.fn(async () => ({ ok: true as const }));
  beforeEach(() => effects.mockClear());
  const program = (steps: unknown[]) => { const v = validate(def(steps)); if (!v.ok) throw new Error(v.error); return { p: compile(v.definition.steps), s: startState(v.definition) }; };

  it('stops at a stop step, and an action without a detail is logged by its name', async () => {
    const { p, s } = program([log('a'), { id: 's', type: 'stop' }, log('b')]);
    const out = await run(p, s, { trigger: {}, roles: [] }, effects);
    expect(out.status).toBe('done');
    expect(out.log.map((e) => [e.stepId, e.detail])).toEqual([['a', 'log'], ['s', 'stopped']]);
    expect(effects).toHaveBeenCalledTimes(1);
  });

  it('an action that throws fails the run with ACTION_FAILED', async () => {
    const { p, s } = program([log('a')]);
    const out = await run(p, s, { trigger: {}, roles: [] }, async () => { throw new Error('boom'); });
    expect(out).toEqual(expect.objectContaining({ status: 'failed', code: 'ACTION_FAILED' }));
  });

  it('holds a run to so many actions, so many steps and so many delays', async () => {
    const actions = program(Array.from({ length: MAX_ACTIONS + 1 }, (_, i) => log(`a${i}`)));
    expect(await run(actions.p, actions.s, { trigger: {}, roles: [] }, effects)).toEqual(expect.objectContaining({ code: 'ACTION_LIMIT' }));
    const steps = program([{ id: 's', type: 'set', name: 'x', value: '1' }]);
    expect(await run(steps.p, { ...steps.s, steps: MAX_STEPS }, { trigger: {}, roles: [] }, effects)).toEqual(expect.objectContaining({ code: 'STEP_LIMIT' }));
    const waits = program([{ id: 'd', type: 'delay', ms: 1_000 }]);
    expect(await run(waits.p, { ...waits.s, delays: MAX_DELAYS }, { trigger: {}, roles: [] }, effects)).toEqual(expect.objectContaining({ code: 'DELAY_LIMIT' }));
    expect(await run(waits.p, { ...waits.s, waited: 7 * 24 * 60 * 60_000 }, { trigger: {}, roles: [] }, effects)).toEqual(expect.objectContaining({ code: 'DELAY_LIMIT' }));
  });

  it('a test says it would wait, and goes on', async () => {
    const { p, s } = program([{ id: 'd', type: 'delay', ms: 1_000 }, log('a')]);
    const out = await run(p, s, { trigger: {}, roles: [] }, effects, { test: true });
    expect(out.status).toBe('done');
    expect(out.log).toEqual([expect.objectContaining({ kind: 'delay', test: true }), expect.objectContaining({ kind: 'action', test: true })]);
    expect(effects).not.toHaveBeenCalled();
  });

  it('a program that ends early is done', async () => {
    const { s } = program([log('a')]);
    expect((await run([undefined as never], s, { trigger: {}, roles: [] }, effects)).status).toBe('done');
  });
});

describe('schedules', () => {
  it('every so many minutes, or once a day at a time in UTC, today or tomorrow', () => {
    expect(nextScheduled({ type: 'manual' }, 0)).toBeNull();
    expect(nextScheduled({ type: 'schedule' }, 0)).toBeNull();
    expect(nextScheduled({ type: 'schedule', everyMinutes: 30 }, 1_000)).toBe(1_000 + 30 * 60_000);
    const morning = Date.UTC(2027, 0, 1, 6, 0);
    expect(nextScheduled({ type: 'schedule', dailyAt: '09:30' }, morning)).toBe(Date.UTC(2027, 0, 1, 9, 30));
    expect(nextScheduled({ type: 'schedule', dailyAt: '05:00' }, morning)).toBe(Date.UTC(2027, 0, 2, 5, 0));
  });
});

describe('import and export', () => {
  const definition = (() => { const v = validate(def([log()])); if (!v.ok) throw new Error(v.error); return v.definition; })();
  it('a document that is not a workflow, or has no name, is refused; what it holds is checked again', () => {
    expect(exportDocument('Greeter', definition)).toEqual({ format: FORMAT, name: 'Greeter', definition });
    expect(importDocument(exportDocument(' Greeter ', definition))).toEqual({ ok: true, name: 'Greeter', definition });
    expect(importDocument(null)).toEqual({ ok: false, error: 'FORMAT_INVALID' });
    expect(importDocument({ format: FORMAT, name: 5, definition })).toEqual({ ok: false, error: 'NAME_INVALID' });
    expect(importDocument({ format: FORMAT, name: 'x'.repeat(81), definition })).toEqual({ ok: false, error: 'NAME_INVALID' });
    expect(importDocument({ format: FORMAT, name: 'G', definition: { trigger: { type: 'nope' } } })).toEqual({ ok: false, error: 'TRIGGER_INVALID' });
  });
});
