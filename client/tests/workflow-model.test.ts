// client/tests/workflow-model.test.ts — the workflow shape on the client (js/core/automation/workflow-model.ts).
import { describe, it, expect } from 'vitest';
import { blankDefinition, blankStep, cleanTrigger, countSteps, freshIds, minutesOf, move, msOfMinutes, newId, type Step } from '../js/core/automation/workflow-model';

describe('workflow model', () => {
  it('makes a blank step of each kind, each with its own id', () => {
    const kinds: Step['type'][] = ['action', 'condition', 'set', 'delay', 'stop'];
    const steps = kinds.map(blankStep);
    expect(steps.map((s) => s.type)).toEqual(kinds);
    expect(new Set(steps.map((s) => s.id)).size).toBe(5);
    expect(steps[1]).toMatchObject({ op: 'contains', then: [], else: [] });
    expect(steps[3]).toMatchObject({ ms: 600_000 });
    expect(newId()).not.toBe(newId());
  });

  it('gives a template new ids all the way down, and leaves the template as it was', () => {
    const tree: Step[] = [{ id: 'c', type: 'condition', left: 'x', op: 'is_empty', then: [{ id: 'a', type: 'stop' }], else: [{ id: 'b', type: 'delay', ms: 1000 }] }];
    const copy = freshIds(tree);
    const ids = (list: Step[]): string[] => list.flatMap((s) => [s.id, ...(s.type === 'condition' ? [...ids(s.then), ...ids(s.else)] : [])]);
    expect(ids(copy).some((id) => ['a', 'b', 'c'].includes(id))).toBe(false);
    expect(ids(tree)).toEqual(['c', 'a', 'b']);
    expect(countSteps(copy)).toBe(3);
  });

  it('moves a step within its list and never past either end', () => {
    const list: Step[] = [{ id: '1', type: 'stop' }, { id: '2', type: 'stop' }, { id: '3', type: 'stop' }];
    expect(move(list, 0, 1).map((s) => s.id)).toEqual(['2', '1', '3']);
    expect(move(list, 2, -1).map((s) => s.id)).toEqual(['1', '3', '2']);
    expect(move(list, 0, -1)).toBe(list);
    expect(move(list, 2, 1)).toBe(list);
  });

  it('sends only the fields of the kind of trigger', () => {
    expect(cleanTrigger({ type: 'member.joined', channelIds: ['c1'], emoji: 'x', everyMinutes: 5 })).toEqual({ type: 'member.joined' });
    expect(cleanTrigger({ type: 'message.created', channelIds: [] })).toEqual({ type: 'message.created' });
    expect(cleanTrigger({ type: 'reaction.added', channelIds: ['c1'], emoji: ' 👍 ' })).toEqual({ type: 'reaction.added', channelIds: ['c1'], emoji: '👍' });
    expect(cleanTrigger({ type: 'reaction.added', emoji: '  ' })).toEqual({ type: 'reaction.added' });
    expect(cleanTrigger({ type: 'schedule', dailyAt: '09:30', everyMinutes: 20 })).toEqual({ type: 'schedule', dailyAt: '09:30' });
    expect(cleanTrigger({ type: 'schedule', everyMinutes: 3 })).toEqual({ type: 'schedule', everyMinutes: 15 });
    expect(cleanTrigger({ type: 'schedule' })).toEqual({ type: 'schedule', everyMinutes: 60 });
  });

  it('turns minutes into a delay the server takes, between one minute and a day', () => {
    expect(msOfMinutes(10)).toBe(600_000);
    expect(msOfMinutes(0)).toBe(60_000);
    expect(msOfMinutes(5000)).toBe(24 * 60 * 60_000);
    expect(minutesOf(90_000)).toBe(2);
    expect(blankDefinition('schedule')).toMatchObject({ trigger: { type: 'schedule' }, variables: {}, steps: [{ type: 'action' }] });
  });
});
