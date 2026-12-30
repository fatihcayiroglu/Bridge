// server/tests/automation-runtime.test.ts — workflows act as their maker, within limits (lib/automation/runtime.ts).
process.env.NODE_ENV = 'test';

const counters = new Map<string, number>();
const cache = { increment: jest.fn(async (key: string) => { const n = (counters.get(key) ?? 0) + 1; counters.set(key, n); return n; }) };
const rights = new Map<string, number>(); // `${user}:${channel|'*'}` -> permission bits
const members = new Map<string, { roles: string[] }>();
const posted: any[] = [];
const runs: any[] = [];
const workflows: any[] = [];
const outcomes: Array<[string, boolean]> = [];
const paused: Array<[string, string, string]> = [];

jest.mock('../lib/redisAdapter', () => ({ cache }));
let automationOn = true;
const tasks: any[] = [];
let encrypted = false;
jest.mock('../lib/channelE2EE', () => ({ getChannelKeyPackage: async () => (encrypted ? {} : null) }));
jest.mock('../lib/labs/switches', () => ({ featureOn: async (id: string) => (id === 'automation' ? automationOn : true) }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../lib/permissions', () => {
  const PERMS = { VIEW_CHANNELS: 1, SEND_MESSAGES: 2, ADD_REACTIONS: 4, MANAGE_SERVER: 8, MANAGE_ROLES: 16, READ_HISTORY: 64, ADMINISTRATOR: 1024 };
  return {
    PERMS,
    hasPermission: (p: number, bit: number) => (p & bit) === bit,
    resolvePermissions: async (u: string, _s: string, c: string | null) => rights.get(`${u}:${c ?? '*'}`) ?? rights.get(`${u}:*`) ?? 0,
    canActOn: async (actor: string, target: string) => !(target === 'boss' && actor !== 'boss'),
    canManageRole: async (_actor: string, roleId: string) => roleId !== 'admin-role',
  };
});
jest.mock('../lib/permCache', () => ({ invalidatePerms: jest.fn() }));
jest.mock('../lib/liveMembership', () => ({ evictSocketsWithoutChannelAccessBestEffort: jest.fn(async () => undefined) }));
jest.mock('../lib/channelActivity', () => ({ publishPersistedMessage: jest.fn(async () => undefined) }));
jest.mock('../lib/messageCache', () => ({ invalidateChannelMessages: jest.fn(async () => undefined) }));
jest.mock('../lib/messageContentPolicy', () => ({ checkMessageContent: jest.fn(async (i: any) => (i.content.includes('badword') ? { kind: 'word', code: 'WORD' } : null)) }));
jest.mock('../lib/storedText', () => ({ normalizeMessageText: (t: string) => t }));
jest.mock('../db/repositories', () => ({
  Servers: { findById: async (id: string) => ({ _id: id, ownerId: 'owner', name: 'Guild' }) },
  Members: {
    findOne: async (u: string) => members.get(u) ?? null,
    addRole: jest.fn(async (u: string, _s: string, r: string) => { const m = members.get(u); if (!m) return null; m.roles.push(r); return m.roles; }),
    removeRole: jest.fn(async (u: string, _s: string, r: string) => { const m = members.get(u); if (!m) return null; m.roles = m.roles.filter((x) => x !== r); return m.roles; }),
  },
  Users: { findById: async (id: string) => ({ _id: id, username: id }) },
  Channels: { findByIdAndServer: async (id: string) => (id.startsWith('c') ? { _id: id, type: 'text' } : null) },
  Roles: { findByIdAndServer: async (id: string) => ({ _id: id, permissions: id === 'mod-role' ? 16 : id === 'big-role' ? 32 : 0 }) },
  ChannelPages: { createTask: jest.fn(async (at: any, by: string, t: any) => { tasks.push({ ...at, by, ...t }); return tasks.length > 3 ? { ok: false, why: 'full' } : { ok: true, value: { id: `t${tasks.length}` } }; }) },
  Messages: {
    create: jest.fn(async (m: any) => { posted.push(m); return m; }),
    setReactionStateAtomic: jest.fn(async () => ({ '👍': ['system'] })),
  },
}));
jest.mock('../db/repositories/AutomationRepository', () => ({
  Automations: {
    version: async (id: string, v: number) => { const w = workflows.find((x) => x._id === id); return w && w.version === v ? { version: v, name: w.name, definition: w.definition } : null; },
    startRun: jest.fn(async (r: any) => { const row = { _id: `r${runs.length + 1}`, status: 'running', log: [], code: null, resumeAt: null, finishedAt: null, ...r }; runs.push(row); return row; }),
    updateRun: jest.fn(async (id: string, change: any) => { Object.assign(runs.find((r) => r._id === id), change); return true; }),
    recordOutcome: jest.fn(async (id: string, failed: boolean) => { outcomes.push([id, failed]); return { paused: false }; }),
    prune: jest.fn(async () => undefined),
    pauseOf: jest.fn(async (s: string, u: string, reason: string) => { paused.push([s, u, reason]); return 1; }),
    active: jest.fn(async (serverId: string, type: string) => workflows.filter((w) => w.serverId === serverId && w.triggerType === type && !w.paused)),
  },
}));

import { start, onMessageCreated, mayManage, SENDS_PER_MINUTE } from '../lib/automation/runtime';
import { validate } from '../lib/automation/engine';

function workflow(steps: unknown[], trigger: unknown = { type: 'manual' }, createdBy = 'maker') {
  const v = validate({ trigger, variables: {}, steps });
  if (!v.ok) throw new Error(v.error);
  const w = { _id: `w${workflows.length + 1}`, serverId: 's1', name: 'Greeter', createdBy, version: 1, definition: v.definition, triggerType: v.definition.trigger.type, paused: false };
  workflows.push(w);
  return w as any;
}
const send = (id: string, text: string, channelId = 'c1') => ({ id, type: 'action', action: 'send_message', channelId, text });

beforeEach(() => {
  counters.clear(); rights.clear(); members.clear(); posted.length = 0; runs.length = 0; workflows.length = 0; outcomes.length = 0; paused.length = 0;
  members.set('maker', { roles: [] }); members.set('ada', { roles: [] }); members.set('boss', { roles: [] });
  rights.set('maker:*', 8 | 16 | 1 | 2 | 4 | 64); // manages the community, gives roles, sends, reacts and reads back
});

describe('who a workflow acts as', () => {
  it('posts as a system message with the workflow name, checked as if the maker had posted it', async () => {
    const out = await start({ workflow: workflow([send('a', 'Hello {{member.name}}')]), triggerType: 'manual', trigger: { 'member.name': 'Ada' }, memberId: 'ada' }) as any;
    expect(out.status).toBe('done');
    expect(posted[0]).toMatchObject({ userId: 'system', displayName: 'Greeter', content: 'Hello Ada', type: 'system' });
    const refused = await start({ workflow: workflow([send('a', 'badword here')]), triggerType: 'manual', trigger: {}, memberId: 'ada' }) as any;
    expect(refused).toMatchObject({ status: 'failed', code: 'CONTENT_REFUSED' });
  });

  it('does nothing the maker may not: a channel they cannot write in, a role above them, a member above them', async () => {
    rights.set('maker:c9', 1); // sees c9 but may not write there
    expect(await start({ workflow: workflow([send('a', 'x', 'c9')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'NO_PERMISSION' });
    expect(await start({ workflow: workflow([{ id: 'r', type: 'action', action: 'add_role', roleId: 'admin-role' }]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'ROLE_ABOVE_AUTHOR' });
    expect(await start({ workflow: workflow([{ id: 'r', type: 'action', action: 'add_role', roleId: 'plain' }]), triggerType: 'manual', trigger: {}, memberId: 'boss' })).toMatchObject({ code: 'MEMBER_ABOVE_AUTHOR' });
    rights.set('maker:*', 8 | 1 | 2); // no longer gives roles
    expect(await start({ workflow: workflow([{ id: 'r', type: 'action', action: 'add_role', roleId: 'plain' }]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'NO_PERMISSION' });
    expect(members.get('ada')!.roles).toEqual([]);
  });

  it('a role is given only when the maker has every right it carries', async () => {
    expect(await start({ workflow: workflow([{ id: 'r', type: 'action', action: 'add_role', roleId: 'mod-role' }]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ status: 'done' });
    expect(await start({ workflow: workflow([{ id: 'r', type: 'action', action: 'add_role', roleId: 'big-role' }]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'ROLE_ABOVE_AUTHOR' });
    expect(members.get('ada')!.roles).toEqual(['mod-role']);
  });

  it('a maker who lost the right to manage the community pauses their workflows; nothing runs', async () => {
    rights.set('maker:*', 1 | 2);
    expect(await mayManage('maker', 's1')).toBe(false);
    expect(await start({ workflow: workflow([send('a', 'x')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toEqual({ refused: 'AUTHOR_LOST_RIGHTS' });
    expect(paused).toEqual([['s1', 'maker', 'AUTHOR_LOST_RIGHTS']]);
    expect(posted).toEqual([]);
  });
});

describe('limits and loops', () => {
  it('holds the messages of all workflows in one channel to a few a minute, and the same text once', async () => {
    const one = (text: string) => start({ workflow: workflow([send('a', text)]), triggerType: 'manual', trigger: {}, memberId: 'ada' });
    for (let i = 0; i < SENDS_PER_MINUTE; i++) await one(`tick ${i}`);
    expect(posted).toHaveLength(SENDS_PER_MINUTE);
    expect(await one('tick 99')).toMatchObject({ code: 'SPAM_LIMIT' });
    counters.clear();
    await one('same');
    expect(await one('same')).toMatchObject({ code: 'DUPLICATE_TEXT' });
  });

  it('a message starts the workflows that listen in its channel; a system message starts none', async () => {
    workflow([send('a', 'seen {{message.content}}')], { type: 'message.created', channelIds: ['c1'] });
    await onMessageCreated({ serverId: 's1', channelId: 'c2', messageId: 'm0', userId: 'ada', content: 'other channel', displayName: 'Ada' });
    await onMessageCreated({ serverId: 's1', channelId: 'c1', messageId: 'm1', userId: 'system', content: 'from a workflow', displayName: 'Greeter' });
    await onMessageCreated({ serverId: 's1', channelId: 'c1', messageId: 'm2', userId: 'ada', content: 'hello', displayName: 'Ada' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(posted.map((p) => p.content)).toEqual(['seen hello']);
  });

  it('a test does nothing and is not counted as a success or a failure', async () => {
    const out = await start({ workflow: workflow([send('a', 'x'), { id: 'r', type: 'action', action: 'add_role', roleId: 'plain' }]), triggerType: 'manual', trigger: {}, memberId: 'ada', test: true }) as any;
    expect(out.status).toBe('done');
    expect(posted).toEqual([]);
    expect(members.get('ada')!.roles).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it('switched off in Labs, nothing starts and nothing is lost; switched on again, it runs (D10-24-08)', async () => {
    const w = workflow([send('a', 'x')]);
    automationOn = false;
    try {
      expect(await start({ workflow: w, triggerType: 'manual', trigger: {}, memberId: 'ada' })).toEqual({ refused: 'FEATURE_PAUSED' });
      expect(posted).toEqual([]);
      expect(runs).toEqual([]);
      expect(paused).toEqual([]);
    } finally { automationOn = true; }
    expect(await start({ workflow: w, triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ status: 'done' });
  });

  it('adds a task to a channel as its maker, checked like a message, and only where the maker may write (D10-11-16)', async () => {
    tasks.length = 0;
    const step = (text: string, channelId = 'c1') => ({ id: 'k', type: 'action', action: 'add_task', channelId, text });
    expect(await start({ workflow: workflow([step('Welcome {{member.name}}')]), triggerType: 'manual', trigger: { 'member.name': 'Ada' }, memberId: 'ada' })).toMatchObject({ status: 'done' });
    expect(tasks).toEqual([{ serverId: 's1', channelId: 'c1', by: 'maker', title: 'Welcome Ada', assigneeId: null, dueAt: null }]);
    expect(await start({ workflow: workflow([step('badword here')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'CONTENT_REFUSED' });
    expect(await start({ workflow: workflow([step('x', 'nope')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'CHANNEL_NOT_FOUND' });
    rights.set('maker:c9', 1 | 2);
    expect(await start({ workflow: workflow([step('x', 'c9')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'NO_PERMISSION' });
    encrypted = true;
    try { expect(await start({ workflow: workflow([step('x')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'CHANNEL_ENCRYPTED' }); }
    finally { encrypted = false; }
    // A few a minute, like messages.
    for (let i = 0; i < SENDS_PER_MINUTE; i++) await start({ workflow: workflow([step(`t${i}`)]), triggerType: 'manual', trigger: {}, memberId: 'ada' });
    expect(await start({ workflow: workflow([step('too fast')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'SPAM_LIMIT' });
    counters.clear();
    expect(await start({ workflow: workflow([step('one more')]), triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ code: 'TASKS_FULL' });
    expect(tasks.filter((t) => t.title === 'badword here')).toEqual([]);
  });

  it('a failed run is counted, so failures in a row can pause the workflow', async () => {
    rights.set('maker:c9', 1);
    await start({ workflow: workflow([send('a', 'x', 'c9')]), triggerType: 'manual', trigger: {}, memberId: 'ada' });
    expect(outcomes).toEqual([['w1', true]]);
  });
});

describe('a bot made in the editor (D10-20-01)', () => {
  it('answers a command in the channel where it was asked, under the workflow name, and nothing else', async () => {
    const bot = workflow([{ id: 'c', type: 'condition', left: '{{message.content}}', op: 'starts_with', right: '!help', then: [send('r', 'Hi {{member.name}}', 'here')], else: [] }], { type: 'message.created' });
    expect(bot.name).toBe('Greeter');
    await onMessageCreated({ serverId: 's1', channelId: 'c7', messageId: 'm1', userId: 'ada', content: 'just talking', displayName: 'Ada' });
    await onMessageCreated({ serverId: 's1', channelId: 'c7', messageId: 'm2', userId: 'ada', content: '!help me', displayName: 'Ada' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(posted).toEqual([expect.objectContaining({ channelId: 'c7', content: 'Hi Ada', displayName: 'Greeter', userId: 'system' })]);
  });

  it('started by hand, there is no channel to answer in', async () => {
    const w = workflow([send('r', 'x', 'here')], { type: 'message.created' });
    expect(await start({ workflow: w, triggerType: 'manual', trigger: {}, memberId: 'ada' })).toMatchObject({ status: 'failed', code: 'CHANNEL_NOT_FOUND' });
    expect(posted).toEqual([]);
  });
});
