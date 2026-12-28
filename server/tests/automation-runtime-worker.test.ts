// server/tests/automation-runtime-worker.test.ts — what tests/automation-runtime.test.ts leaves out of
// lib/automation/runtime.ts: who may manage workflows, each action's refusals, reactions, roles taken away, members
// joining and reactions starting workflows, and the worker that resumes waiting runs and starts scheduled ones.
process.env.NODE_ENV = 'test';

const counters = new Map<string, number>();
const cache = { increment: jest.fn(async (key: string) => { const n = (counters.get(key) ?? 0) + 1; counters.set(key, n); return n; }) };
const rights = new Map<string, number>();
const members = new Map<string, { roles: unknown }>();
let servers: Record<string, { ownerId: string; name?: string } | null> = {};
let automationOn = true;
const told: Array<[string, string, unknown]> = [];
const posted: any[] = [];

jest.mock('../lib/redisAdapter', () => ({ cache }));
jest.mock('../lib/channelE2EE', () => ({ getChannelKeyPackage: async () => null }));
jest.mock('../lib/labs/switches', () => ({ featureOn: async () => automationOn }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../lib/permissions', () => {
  const PERMS = { VIEW_CHANNELS: 1, SEND_MESSAGES: 2, ADD_REACTIONS: 4, MANAGE_SERVER: 8, MANAGE_ROLES: 16, READ_HISTORY: 64, ADMINISTRATOR: 1024 };
  return {
    PERMS,
    hasPermission: (p: number, bit: number) => (p & bit) === bit,
    resolvePermissions: async (u: string, _s: string, c: string | null) => rights.get(`${u}:${c ?? '*'}`) ?? rights.get(`${u}:*`) ?? 0,
    canActOn: async () => true,
    canManageRole: async () => true,
  };
});
jest.mock('../lib/permCache', () => ({ invalidatePerms: jest.fn() }));
jest.mock('../lib/liveMembership', () => ({ evictSocketsWithoutChannelAccessBestEffort: jest.fn(async () => undefined) }));
jest.mock('../lib/channelActivity', () => ({ publishPersistedMessage: jest.fn(async () => undefined) }));
jest.mock('../lib/messageCache', () => ({ invalidateChannelMessages: jest.fn(async () => undefined) }));
jest.mock('../lib/messageContentPolicy', () => ({ checkMessageContent: jest.fn(async () => null) }));
jest.mock('../lib/storedText', () => ({ normalizeMessageText: (t: string) => t }));
const mockMessages = {
  create: jest.fn(async (m: any) => { posted.push(m); return m; }),
  setReactionStateAtomic: jest.fn(),
  findById: jest.fn(),
  update: jest.fn(async () => undefined),
};
const mockChannels = new Map<string, { type?: string }>();
jest.mock('../db/repositories', () => ({
  Servers: { findById: async (id: string) => (id in servers ? servers[id] : { _id: id, ownerId: 'owner', name: 'Guild' }) },
  Members: {
    findOne: async (u: string) => members.get(u) ?? null,
    addRole: jest.fn(async () => ['r']),
    removeRole: jest.fn(async (u: string) => (u === 'ghost' ? null : [])),
  },
  Users: { findById: async (id: string) => (id === 'nameless' ? null : { _id: id, displayName: id === 'maker' ? 'Maker' : '' , username: id }) },
  Channels: { findByIdAndServer: async (id: string) => mockChannels.get(id) ?? null },
  Roles: { findByIdAndServer: async (id: string) => (id === 'gone' ? null : { _id: id, permissions: 0 }) },
  ChannelPages: { createTask: jest.fn(async () => ({ ok: false, why: 'other' })) },
  get Messages() { return mockMessages; },
}));
const fn = (impl?: (...a: any[]) => any) => jest.fn<any, any[]>(impl);
const mockAuto = {
  version: fn(),
  startRun: fn(async (r: any) => ({ _id: 'run1', status: 'running', log: [], code: null, resumeAt: null, finishedAt: null, ...r })),
  updateRun: fn(async () => true),
  recordOutcome: fn(async () => ({ paused: false })),
  prune: fn(async () => undefined),
  pauseOf: fn(async () => 1),
  active: fn(async () => []),
  claimWaiting: fn(async () => []),
  get: fn(),
  dueSchedules: fn(async () => []),
  claimSchedule: fn(async () => true),
};
jest.mock('../db/repositories/AutomationRepository', () => ({ get Automations() { return mockAuto; } }));

import {
  effectsFor, mayManage, onMemberJoined, onReactionAdded, setAutomationIo, start, startAutomationJob, stopAutomationJob, tick,
  FAILURES_TO_PAUSE, RUNS_PER_HOUR, STARTS_PER_MINUTE,
} from '../lib/automation/runtime';
import { validate, startState } from '../lib/automation/engine';

const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => told.push([room, event, payload]) }) };
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

function def(steps: unknown[], trigger: unknown = { type: 'manual' }) {
  const v = validate({ trigger, variables: {}, steps });
  if (!v.ok) throw new Error(v.error);
  return v.definition;
}
function workflow(steps: unknown[], trigger: unknown = { type: 'manual' }, over: Record<string, unknown> = {}) {
  const definition = def(steps, trigger);
  return { _id: 'w1', serverId: 's1', name: 'Greeter', createdBy: 'maker', version: 1, definition, triggerType: definition.trigger.type, paused: false, nextRunAt: null, ...over } as any;
}
const log = { id: 'l', type: 'action', action: 'log', text: 'noted' };
const W = workflow([log]);
const target = (over: Record<string, string | null> = {}) => ({ memberId: 'ada', messageId: 'm1', channelId: 'c1', ...over });
const CTX = { trigger: {}, roles: [], vars: {} };

beforeEach(() => {
  jest.clearAllMocks();
  counters.clear(); rights.clear(); members.clear(); told.length = 0; posted.length = 0;
  servers = {};
  automationOn = true;
  mockChannels.clear();
  mockChannels.set('c1', { type: 'text' }).set('c2', {}).set('v1', { type: 'voice' });
  members.set('maker', { roles: [] }); members.set('ada', { roles: '["r1","r2"]' });
  rights.set('maker:*', 8 | 16 | 1 | 2 | 4 | 64);
  mockAuto.version.mockImplementation(async (_id: string, v: number) => ({ version: v, definition: W.definition }));
  mockAuto.updateRun.mockResolvedValue(true);
  mockAuto.recordOutcome.mockResolvedValue({ paused: false });
  mockAuto.active.mockResolvedValue([]);
  mockAuto.claimWaiting.mockResolvedValue([]);
  mockAuto.dueSchedules.mockResolvedValue([]);
  mockAuto.claimSchedule.mockResolvedValue(true);
  setAutomationIo(io as never);
});
afterAll(() => { stopAutomationJob(); setAutomationIo(null); });

describe('who may manage workflows', () => {
  it('the owner, or a member who manages the community or administers it', async () => {
    servers = { gone: null };
    expect(await mayManage('maker', 'gone')).toBe(false);
    expect(await mayManage('owner', 's1')).toBe(true);
    expect(await mayManage('stranger', 's1')).toBe(false);
    members.set('admin', { roles: [] });
    rights.set('admin:*', 1024);
    expect(await mayManage('admin', 's1')).toBe(true);
    members.set('plain', { roles: [] });
    expect(await mayManage('plain', 's1')).toBe(false);
  });
});

describe('what each action may do', () => {
  it('nothing acts for a workflow whose maker is gone; a log step only writes to the log', async () => {
    expect(await effectsFor({ ...W, createdBy: null }, target())({ action: 'log' } as never, '', CTX)).toEqual({ ok: false, code: 'AUTHOR_GONE' });
    expect(await effectsFor(W, target())({ action: 'log' } as never, '', CTX)).toEqual({ ok: true, detail: 'log' });
  });

  it('a message goes only to a text channel of the community, with words in it', async () => {
    const fx = effectsFor(W, target({ channelId: null }));
    expect(await fx({ action: 'send_message', channelId: 'here' } as never, 'x', CTX)).toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    expect(await fx({ action: 'send_message', channelId: 'v1' } as never, 'x', CTX)).toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    expect(await fx({ action: 'send_message', channelId: 'nope' } as never, 'x', CTX)).toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    expect(await fx({ action: 'send_message', channelId: 'c2' } as never, '   ', CTX)).toEqual({ ok: false, code: 'TEXT_EMPTY' });
    expect(await fx({ action: 'send_message', channelId: 'c2' } as never, undefined as never, CTX)).toEqual({ ok: false, code: 'TEXT_EMPTY' });
    expect(await fx({ action: 'send_message', channelId: 'c2' } as never, 'hello', CTX)).toEqual({ ok: true, detail: 'send_message' });
    // A maker with no profile any more: the workflow's own name is the name the rules are read with.
    const fxNameless = effectsFor({ ...W, createdBy: 'nameless' }, target());
    rights.set('nameless:*', 1 | 2);
    expect(await fxNameless({ action: 'send_message', channelId: 'c1' } as never, 'other', CTX)).toEqual({ ok: true, detail: 'send_message' });
    const { checkMessageContent } = jest.requireMock('../lib/messageContentPolicy');
    expect(checkMessageContent.mock.calls.map((c: any[]) => c[0].displayName)).toEqual(['Maker', 'Greeter']);
  });

  it('a task goes only to a text channel, with a title; a store that fails says so', async () => {
    const fx = effectsFor(W, target({ channelId: null }));
    expect(await fx({ action: 'add_task', channelId: 'here' } as never, 'x', CTX)).toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    expect(await fx({ action: 'add_task', channelId: 'v1' } as never, 'x', CTX)).toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    expect(await fx({ action: 'add_task', channelId: 'c2' } as never, '\u0001 ', CTX)).toEqual({ ok: false, code: 'TEXT_EMPTY' });
    expect(await fx({ action: 'add_task', channelId: 'c2' } as never, undefined as never, CTX)).toEqual({ ok: false, code: 'TEXT_EMPTY' });
    expect(await fx({ action: 'add_task', channelId: 'c2' } as never, 'Do it', CTX)).toEqual({ ok: false, code: 'TASK_FAILED' });
    rights.set('nameless:*', 1 | 2 | 64);
    expect(await effectsFor({ ...W, createdBy: 'nameless' }, target())({ action: 'add_task', channelId: 'c1' } as never, 'x', CTX)).toEqual({ ok: false, code: 'TASK_FAILED' });
  });

  it('a role needs a member, a role of the community, and is taken away as it is given', async () => {
    expect(await effectsFor(W, target({ memberId: null }))({ action: 'add_role', roleId: 'r' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_MEMBER' });
    expect(await effectsFor(W, target())({ action: 'add_role', roleId: 'gone' } as never, '', CTX)).toEqual({ ok: false, code: 'ROLE_NOT_FOUND' });
    expect(await effectsFor(W, target({ memberId: 'stranger' }))({ action: 'add_role', roleId: 'r' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_MEMBER' });
    members.set('ghost', { roles: [] });
    expect(await effectsFor(W, target({ memberId: 'ghost' }))({ action: 'remove_role', roleId: 'r' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_MEMBER' });
    expect(await effectsFor(W, target())({ action: 'remove_role', roleId: 'r' } as never, '', CTX)).toEqual({ ok: true, detail: 'remove_role' });
    expect(told).toEqual([['user:ada', 'role:revoked', { serverId: 's1', roleId: 'r' }]]);
    // The maker may give a role to themselves; an administrator gives any role.
    rights.set('maker:*', 1024);
    expect(await effectsFor(W, target({ memberId: 'maker' }))({ action: 'add_role', roleId: 'r' } as never, '', CTX)).toEqual({ ok: true, detail: 'add_role' });
  });

  it('a reaction needs a message, the right to react, and is kept even where the quick write cannot', async () => {
    const fx = effectsFor(W, target());
    expect(await effectsFor(W, target({ messageId: null }))({ action: 'react', emoji: '👍' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_MESSAGE' });
    rights.set('maker:c1', 1);
    expect(await fx({ action: 'react', emoji: '👍' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_PERMISSION' });
    rights.delete('maker:c1');
    mockMessages.setReactionStateAtomic.mockResolvedValueOnce(false);
    expect(await fx({ action: 'react', emoji: '👍' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_MESSAGE' });
    mockMessages.setReactionStateAtomic.mockResolvedValueOnce(null);
    mockMessages.findById.mockResolvedValueOnce(null);
    expect(await fx({ action: 'react', emoji: '👍' } as never, '', CTX)).toEqual({ ok: false, code: 'NO_MESSAGE' });
    mockMessages.setReactionStateAtomic.mockResolvedValueOnce(null);
    mockMessages.findById.mockResolvedValueOnce({ reactions: { '👍': ['ada'] } });
    expect(await fx({ action: 'react', emoji: '👍' } as never, '', CTX)).toEqual({ ok: true, detail: 'react' });
    expect(mockMessages.update).toHaveBeenLastCalledWith('m1', { reactions: { '👍': ['ada', 'system'] } });
    mockMessages.setReactionStateAtomic.mockResolvedValueOnce(null);
    mockMessages.findById.mockResolvedValueOnce({ reactions: { '👍': ['system'] } });
    await fx({ action: 'react', emoji: '👍' } as never, '', CTX);
    expect(mockMessages.update).toHaveBeenLastCalledWith('m1', { reactions: { '👍': ['system'] } });
    mockMessages.setReactionStateAtomic.mockResolvedValueOnce(null);
    mockMessages.findById.mockResolvedValueOnce({});
    await fx({ action: 'react', emoji: '🎉' } as never, '', CTX);
    expect(mockMessages.update).toHaveBeenLastCalledWith('m1', { reactions: { '🎉': ['system'] } });
    expect(told.filter(([, e]) => e === 'message:reaction')).toHaveLength(3);
  });

  it('works without a socket server to tell', async () => {
    setAutomationIo(null);
    expect(await effectsFor(W, target())({ action: 'remove_role', roleId: 'r' } as never, '', CTX)).toEqual({ ok: true, detail: 'remove_role' });
    mockMessages.setReactionStateAtomic.mockResolvedValueOnce({ '👍': ['system'] });
    expect(await effectsFor(W, target())({ action: 'react', emoji: '👍' } as never, '', CTX)).toEqual({ ok: true, detail: 'react' });
    expect(told).toEqual([]);
  });
});

describe('starting a run', () => {
  it('a workflow with no maker is refused without pausing anything; a test of one whose maker lost rights pauses nothing', async () => {
    expect(await start({ workflow: { ...W, createdBy: null }, triggerType: 'manual', trigger: {}, memberId: null })).toEqual({ refused: 'AUTHOR_LOST_RIGHTS' });
    expect(mockAuto.pauseOf).toHaveBeenCalledWith('s1', '', 'AUTHOR_LOST_RIGHTS');
    mockAuto.pauseOf.mockClear();
    rights.set('maker:*', 1);
    expect(await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: null, test: true })).toEqual({ refused: 'AUTHOR_LOST_RIGHTS' });
    expect(mockAuto.pauseOf).not.toHaveBeenCalled();
    mockAuto.pauseOf.mockRejectedValueOnce(new Error('down'));
    expect(await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: null })).toEqual({ refused: 'AUTHOR_LOST_RIGHTS' });
  });

  it('runs at most so many times an hour', async () => {
    counters.set('automation:runs:w1', RUNS_PER_HOUR);
    expect(await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: null })).toEqual({ refused: 'RATE_LIMITED' });
    expect(mockAuto.startRun).not.toHaveBeenCalled();
  });

  it('uses the saved version, or the workflow as it is when there is none; the member\'s roles go with the run', async () => {
    mockAuto.version.mockResolvedValueOnce(null);
    const out = await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: 'ada', startedBy: 'maker' }) as any;
    expect(out.status).toBe('done');
    expect(mockAuto.startRun).toHaveBeenCalledWith(expect.objectContaining({ startedBy: 'maker', context: expect.objectContaining({ roles: ['r1', 'r2'], messageId: null, channelId: null }) }));
    members.set('ada', { roles: 'not json' });
    await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: 'ada' });
    expect(mockAuto.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ startedBy: null, context: expect.objectContaining({ roles: [] }) }));
    members.set('ada', { roles: '{"a":1}' });
    await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: 'ada' });
    expect(mockAuto.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ context: expect.objectContaining({ roles: [] }) }));
    members.set('ada', { roles: 7 });
    await start({ workflow: W, triggerType: 'manual', trigger: {}, memberId: 'ada' });
    expect(mockAuto.startRun).toHaveBeenLastCalledWith(expect.objectContaining({ context: expect.objectContaining({ roles: [] }) }));
  });

  it('a run that waits is kept waiting and is not counted; failures in a row pause the workflow and the community hears it', async () => {
    const waits = workflow([{ id: 'd', type: 'delay', ms: 60_000 }, log]);
    mockAuto.version.mockResolvedValue({ version: 1, definition: waits.definition });
    const out = await start({ workflow: waits, triggerType: 'manual', trigger: {}, memberId: null }) as any;
    expect(out.status).toBe('waiting');
    expect(out.resumeAt).toEqual(expect.any(Number));
    expect(mockAuto.recordOutcome).not.toHaveBeenCalled();
    expect(mockAuto.prune).not.toHaveBeenCalled();

    const fails = workflow([{ id: 'a', type: 'action', action: 'send_message', channelId: 'nope', text: 'x' }]);
    mockAuto.version.mockResolvedValue({ version: 1, definition: fails.definition });
    mockAuto.recordOutcome.mockResolvedValueOnce({ paused: true });
    mockAuto.prune.mockRejectedValueOnce(new Error('down'));
    expect(await start({ workflow: fails, triggerType: 'manual', trigger: {}, memberId: null })).toMatchObject({ status: 'failed', code: 'CHANNEL_NOT_FOUND' });
    expect(mockAuto.recordOutcome).toHaveBeenCalledWith('w1', true, FAILURES_TO_PAUSE, expect.any(Number));
    expect(told).toContainEqual(['server:s1', 'automation:paused', { workflowId: 'w1', reason: 'FAILURES' }]);

    // A run that another turn wrote first is not counted twice.
    mockAuto.updateRun.mockResolvedValueOnce(false);
    mockAuto.recordOutcome.mockClear();
    await start({ workflow: fails, triggerType: 'manual', trigger: {}, memberId: null });
    expect(mockAuto.recordOutcome).not.toHaveBeenCalled();
  });
});

describe('events that start workflows', () => {
  it('a member who joins starts the workflows that listen for it, under the per-minute limit', async () => {
    const joined = workflow([log], { type: 'member.joined' });
    mockAuto.active.mockResolvedValue([joined, { ...joined, _id: 'w2' }]);
    counters.set('automation:starts:w2', STARTS_PER_MINUTE);
    await onMemberJoined({ serverId: 's1', userId: 'ada', displayName: 'Ada' });
    await flush();
    expect(mockAuto.startRun).toHaveBeenCalledTimes(1);
    expect(mockAuto.startRun.mock.calls[0]![0]).toEqual(expect.objectContaining({ workflowId: 'w1', triggerType: 'member.joined' }));
    await onMemberJoined({ serverId: 's1', userId: 'ada', displayName: undefined as never });
    await flush();
    expect(mockAuto.startRun.mock.calls[1]![0].context.trigger['member.name']).toBe('');
  });

  it('a reaction starts workflows for its channel and emoji; a workflow\'s own reaction starts none', async () => {
    const any = workflow([log], { type: 'reaction.added' });
    const only = { ...workflow([log], { type: 'reaction.added', channelIds: ['c2'], emoji: '🎉' }), _id: 'w2' };
    mockAuto.active.mockResolvedValue([any, only]);
    await onReactionAdded({ serverId: 's1', channelId: 'c1', messageId: 'm1', userId: 'system', emoji: '👍', displayName: '' });
    expect(mockAuto.active).not.toHaveBeenCalled();
    await onReactionAdded({ serverId: 's1', channelId: 'c1', messageId: 'm1', userId: 'ada', emoji: '🎉', displayName: 'Ada' });
    await onReactionAdded({ serverId: 's1', channelId: 'c2', messageId: 'm1', userId: 'ada', emoji: '👍', displayName: undefined as never });
    await onReactionAdded({ serverId: 's1', channelId: 'c2', messageId: 'm1', userId: 'ada', emoji: '🎉', displayName: 'Ada' });
    await flush();
    expect(mockAuto.startRun.mock.calls.map((c: any[]) => [c[0].workflowId, c[0].context.trigger['channel.id'], c[0].context.trigger['reaction.emoji']]))
      .toEqual([['w1', 'c1', '🎉'], ['w1', 'c2', '👍'], ['w1', 'c2', '🎉'], ['w2', 'c2', '🎉']]);
  });

  it('nothing starts when the workflows cannot be read, and a run that throws is only logged', async () => {
    mockAuto.active.mockRejectedValueOnce(new Error('down'));
    await onMemberJoined({ serverId: 's1', userId: 'ada', displayName: 'Ada' });
    expect(mockAuto.startRun).not.toHaveBeenCalled();
    mockAuto.active.mockResolvedValue([workflow([log], { type: 'member.joined' })]);
    mockAuto.startRun.mockRejectedValueOnce(new Error('boom'));
    servers = { s1: { ownerId: 'owner' } };
    await onMemberJoined({ serverId: 's1', userId: 'ada', displayName: 'Ada' });
    await flush();
    const logger = jest.requireMock('../lib/logger').default;
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'automation.run_failed' }), expect.any(String));
  });
});

describe('the worker', () => {
  const waitingRun = (over: Record<string, unknown> = {}) => ({
    _id: 'run9', workflowId: 'w1', serverId: 's1', version: 1, test: false, state: startState(W.definition),
    context: { trigger: {}, roles: [], memberId: null, messageId: null, channelId: null }, ...over,
  });

  it('does nothing while workflows are switched off', async () => {
    automationOn = false;
    await tick();
    expect(mockAuto.claimWaiting).not.toHaveBeenCalled();
  });

  it('resumes a waiting run with the version it started with, and cancels one whose workflow is paused or whose maker lost rights', async () => {
    mockAuto.claimWaiting.mockResolvedValue([waitingRun(), waitingRun({ _id: 'run10' }), waitingRun({ _id: 'run11' }), waitingRun({ _id: 'run12' }), waitingRun({ _id: 'run13' })]);
    mockAuto.get
      .mockResolvedValueOnce(W)
      .mockResolvedValueOnce({ ...W, paused: true })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...W, createdBy: null })
      .mockResolvedValueOnce({ ...W, createdBy: 'nobody' });
    await tick(1_000);
    const changes = mockAuto.updateRun.mock.calls.map((c: any[]) => [c[0], c[1].status, c[1].log?.[0]?.detail]);
    expect(changes).toEqual([
      ['run9', 'done', 'log'],
      ['run10', 'cancelled', 'PAUSED'],
      ['run11', 'cancelled', 'AUTHOR_LOST_RIGHTS'],
      ['run12', 'cancelled', 'AUTHOR_LOST_RIGHTS'],
      ['run13', 'cancelled', 'AUTHOR_LOST_RIGHTS'],
    ]);
    expect(mockAuto.updateRun.mock.calls[0]![2]).toMatch(/^automation:/);
  });

  it('a run whose version is gone fails; one that throws is left for the lease to end', async () => {
    mockAuto.claimWaiting.mockResolvedValue([waitingRun(), waitingRun({ _id: 'run10' })]);
    mockAuto.get.mockResolvedValueOnce(W).mockRejectedValueOnce(new Error('down'));
    mockAuto.version.mockResolvedValueOnce(null);
    await tick(1_000);
    expect(mockAuto.updateRun).toHaveBeenCalledTimes(1);
    expect(mockAuto.updateRun.mock.calls[0]![1]).toEqual(expect.objectContaining({ status: 'failed', code: 'VERSION_GONE' }));
    const logger = jest.requireMock('../lib/logger').default;
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'automation.resume_failed', runId: 'run10' }), expect.any(String));
  });

  it('starts each scheduled workflow that is due once, by claiming its next time first', async () => {
    const every = workflow([log], { type: 'schedule', everyMinutes: 60 }, { nextRunAt: 500 });
    mockAuto.dueSchedules.mockResolvedValue([every, { ...every, _id: 'w2' }]);
    mockAuto.claimSchedule.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await tick(1_000);
    await flush();
    expect(mockAuto.claimSchedule).toHaveBeenNthCalledWith(1, 'w1', 500, 1_000 + 3_600_000);
    expect(mockAuto.startRun).toHaveBeenCalledTimes(1);
    expect(mockAuto.startRun.mock.calls[0]![0]).toEqual(expect.objectContaining({ triggerType: 'schedule', context: expect.objectContaining({ trigger: expect.objectContaining({ 'server.name': 'Guild' }) }) }));

    // A schedule that fails to start is only logged; a community with no name is named with nothing.
    servers = { s1: { ownerId: 'owner' } };
    mockAuto.claimSchedule.mockResolvedValue(true);
    mockAuto.dueSchedules.mockResolvedValue([{ ...every, nextRunAt: 2_000 }]);
    mockAuto.startRun.mockRejectedValueOnce(new Error('boom'));
    await tick(1_000);
    await flush();
    expect(mockAuto.claimSchedule).toHaveBeenLastCalledWith('w1', 2_000, 2_000 + 3_600_000);
    const logger = jest.requireMock('../lib/logger').default;
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'automation.schedule_failed' }), expect.any(String));
  });

  it('runs on a timer that starts once, logs a turn that fails, and stops', async () => {
    jest.useFakeTimers();
    try {
      startAutomationJob(io as never);
      startAutomationJob(io as never);
      mockAuto.claimWaiting.mockRejectedValueOnce(new Error('down'));
      jest.advanceTimersByTime(15_000);
      jest.useRealTimers();
      await flush();
      const logger = jest.requireMock('../lib/logger').default;
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'automation.tick_failed' }), expect.any(String));
      expect(mockAuto.claimWaiting).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      stopAutomationJob();
      stopAutomationJob();
    }
  });
});
