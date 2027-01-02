// Tasks of a channel added or changed without a connection (D10-11-10, D10-11-13): they wait on this device, in order and
// encrypted, for one person only; a task made by an answer that never arrived is not made again, a change the task already
// has is not sent twice, and nothing stays of a channel that is no longer to be seen.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

import {
  STEPS_KEPT, alreadyChanged, dropChannelTasks, dropTaskWaitOutside, dropWaitingTask, keepWaitingTask, madeMeanwhile,
  readWaitingTasks, sameTitled, withWaiting, type TaskLike, type WaitingStep,
} from '../js/core/local-first/task-wait.ts';

const task = (id: string, title: string, createdBy: string | null = 'me', extra: Partial<TaskLike> = {}): TaskLike => ({ id, title, version: 1, createdBy, done: false, ...extra });
const add = (key: string, title: string, seen: string[] = []): WaitingStep => ({ kind: 'add', key, title, seen });
const change = (key: string, id: string, c: WaitingStep extends infer S ? S extends { kind: 'change' } ? S['change'] : never : never): WaitingStep => ({ kind: 'change', key, id, version: 1, change: c });

describe('tasks that wait for a connection', () => {
  beforeEach(async () => { for (const c of ['c1', 'c2', 'c3']) { await dropChannelTasks('me', c); await dropChannelTasks('other', c); } });

  it('keeps the steps in the order they were made, for this person only, until each is settled', async () => {
    expect(await readWaitingTasks('me', 'c1')).toEqual([]);
    expect(await keepWaitingTask('me', 's', 'c1', add('k1', 'Buy milk'))).toBe(true);
    expect(await keepWaitingTask('me', 's', 'c1', change('k2', 't1', { done: true }))).toBe(true);
    expect((await readWaitingTasks('me', 'c1')).map((s) => s.key)).toEqual(['k1', 'k2']);
    expect(await readWaitingTasks('other', 'c1')).toEqual([]);
    await dropWaitingTask('me', 'c1', 'k1');
    expect((await readWaitingTasks('me', 'c1')).map((s) => s.key)).toEqual(['k2']);
    await dropWaitingTask('me', 'c1', 'k2');
    expect(await readWaitingTasks('me', 'c1')).toEqual([]);
  });

  it('refuses what is not a step, and more than it keeps', async () => {
    expect(await keepWaitingTask('me', 's', 'c1', { kind: 'change', key: 'x', id: 't', version: 1.5, change: {} } as WaitingStep)).toBe(false);
    expect(await keepWaitingTask('me', 's', 'c1', { kind: 'change', key: 'x', id: 't', version: 1, change: { status: 'later' } } as unknown as WaitingStep)).toBe(false);
    for (let i = 0; i < STEPS_KEPT; i++) expect(await keepWaitingTask('me', 's', 'c1', add(`k${i}`, `T${i}`))).toBe(true);
    expect(await keepWaitingTask('me', 's', 'c1', add('one-more', 'T'))).toBe(false);
    expect(await readWaitingTasks('me', 'c1')).toHaveLength(STEPS_KEPT);
  });

  it('lets go of the channels of a server that are no longer to be seen', async () => {
    await keepWaitingTask('me', 's', 'c1', add('k1', 'A'));
    await keepWaitingTask('me', 's', 'c2', add('k2', 'B'));
    await keepWaitingTask('me', 'other-server', 'c3', add('k3', 'C'));
    await dropTaskWaitOutside('me', 's', ['c1']);
    expect(await readWaitingTasks('me', 'c1')).toHaveLength(1);
    expect(await readWaitingTasks('me', 'c2')).toEqual([]);
    expect(await readWaitingTasks('me', 'c3')).toHaveLength(1);
  });

  it('knows an added task that an answer which never arrived already made', () => {
    const before = [task('t1', 'Buy milk'), task('t2', 'Buy milk', 'someone')];
    const step = add('k', ' Buy milk ', sameTitled(before, 'me', 'Buy milk')) as Extract<WaitingStep, { kind: 'add' }>;
    expect(step.seen).toEqual(['t1']);
    expect(madeMeanwhile(step, before, 'me')).toBe(false);
    expect(madeMeanwhile(step, [...before, task('t3', 'Buy milk', 'someone')], 'me')).toBe(false);
    expect(madeMeanwhile(step, [...before, task('t4', 'Buy milk')], 'me')).toBe(true);
  });

  it('knows a change the task already has, and one it does not', () => {
    const now = task('t1', 'Call Ada', 'me', { done: true, status: 'done', assigneeId: null, dueAt: null });
    expect(alreadyChanged({ done: true }, now)).toBe(true);
    expect(alreadyChanged({ title: ' Call Ada ' }, now)).toBe(true);
    expect(alreadyChanged({ assigneeId: null }, now)).toBe(true);
    expect(alreadyChanged({ done: false }, now)).toBe(false);
    expect(alreadyChanged({ status: 'doing' }, now)).toBe(false);
    expect(alreadyChanged({ dueAt: 5 }, now)).toBe(false);
  });

  it('shows the tasks as they will be once the steps are sent', () => {
    const tasks = [task('t1', 'A'), task('t2', 'B')];
    const shown = withWaiting(tasks, [change('k1', 't1', { done: true }), add('k2', 'C'), change('k3', 't1', { title: 'A!' })]);
    expect(shown).toEqual([{ ...tasks[0], done: true, title: 'A!' }, tasks[1]]);
    expect(tasks[0]!.done).toBe(false);
  });

  it('handles empty ids, missing records, and invalid change payloads safely', async () => {
    expect(await readWaitingTasks('', 'c1')).toEqual([]);
    expect(await keepWaitingTask('', 's', 'c1', add('k1', 'A'))).toBe(false);
    expect(await keepWaitingTask('me', 's', '', add('k1', 'A'))).toBe(false);
    expect(await keepWaitingTask('me', 's', 'c1', null as unknown as WaitingStep)).toBe(false);
    expect(await keepWaitingTask('me', 's', 'c1', { kind: 'change', key: 'k', id: 't', version: 1, change: null } as unknown as WaitingStep)).toBe(false);
    expect(await keepWaitingTask('me', 's', 'c1', { kind: 'change', key: 'k', id: 't', version: 1, change: { dueAt: Number.NaN } } as unknown as WaitingStep)).toBe(false);
    await dropWaitingTask('', 'c1', 'k1');
    await dropWaitingTask('me', 'never-created', 'k1');
    await dropChannelTasks('', 'c1');
    await dropTaskWaitOutside('', 's', []);
    expect(alreadyChanged({ title: '' }, task('t1', ''))).toBe(true);
    expect(alreadyChanged({ assigneeId: null }, task('t1', 'A', 'me', { assigneeId: undefined }))).toBe(true);
  });
});
