// Workflows on PostgreSQL (migration 127): versions kept, a save over another refused, a waiting run taken by one
// worker only, a schedule claimed once, failures in a row pause, history pruned, and all gone with the community.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('automation', () => {
  const P = `au_${Math.random().toString(36).slice(2, 10)}`;
  const user = `${P}-u`;
  const server = `${P}-s`;
  let c: Client;
  const def = (text: string, trigger: Record<string, unknown> = { type: 'manual' }) => ({
    trigger, variables: {}, steps: [{ id: 'a', type: 'action', action: 'log', text }],
  }) as never;

  beforeAll(async () => {
    const { db } = await import('../../db/postgres');
    await (db as unknown as { _initSchema: () => Promise<void> })._initSchema();
    c = new Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0)`, [user]);
    await c.query(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, 'auto', $2, 1)`, [server, user]);
  });
  afterAll(async () => {
    await c.query('DELETE FROM servers WHERE _id = $1', [server]);
    await c.query('DELETE FROM users WHERE _id = $1', [user]);
    await c.end();
    const { db } = await import('../../db/postgres');
    try { await db._pool.end(); } catch { /* already closed */ }
  });

  it('keeps every version, refuses a save over a newer one, and keeps runs to the version they started with', async () => {
    const { Automations } = await import('../../db/repositories/AutomationRepository');
    const w = await Automations.create({ serverId: server, name: 'One', createdBy: user, definition: def('v1') }, 1000);
    expect(w).toMatchObject({ version: 1, paused: true, triggerType: 'manual' });
    const saved = await Automations.save(w._id, server, { name: 'One', definition: def('v2'), savedBy: user, expectedVersion: 1 }, 2000);
    expect(saved).toMatchObject({ version: 2 });
    expect(await Automations.save(w._id, server, { name: 'One', definition: def('v3'), savedBy: user, expectedVersion: 1 })).toBe('conflict');
    expect((await Automations.versions(w._id)).map((v) => v.version)).toEqual([2, 1]);
    expect((await Automations.version(w._id, 1))?.definition).toMatchObject({ steps: [{ text: 'v1' }] });
    expect(await Automations.get(w._id, 'another-server')).toBeNull();
  });

  it('a waiting run is taken by one worker, and only that worker writes it', async () => {
    const { Automations } = await import('../../db/repositories/AutomationRepository');
    const w = await Automations.create({ serverId: server, name: 'Wait', createdBy: user, definition: def('x') });
    const r = await Automations.startRun({ workflowId: w._id, serverId: server, version: 1, triggerType: 'manual', test: false,
      state: { pc: 0, vars: {}, steps: 0, actions: 0, delays: 0, waited: 0 }, context: { trigger: {}, roles: [], memberId: null, messageId: null, channelId: null },
      startedBy: user, startedAt: 10 });
    expect(await Automations.updateRun(r._id, { status: 'waiting', state: { pc: 1, vars: {}, steps: 1, actions: 0, delays: 1, waited: 5 }, log: [{ stepId: 'd', kind: 'delay', ok: true, detail: '5' }], resumeAt: 100 })).toBe(true);
    const [a, b] = await Promise.all([Automations.claimWaiting(200, 'one', 60_000, 10), Automations.claimWaiting(200, 'two', 60_000, 10)]);
    const mine = [...a, ...b].filter((x) => x._id === r._id);
    expect(mine).toHaveLength(1);
    const owner = a.some((x) => x._id === r._id) ? 'one' : 'two';
    expect(await Automations.updateRun(r._id, { status: 'done', state: mine[0].state, log: [], finishedAt: 300 }, owner === 'one' ? 'two' : 'one')).toBe(false);
    expect(await Automations.updateRun(r._id, { status: 'done', state: mine[0].state, log: [{ stepId: 'a', kind: 'action', ok: true, detail: 'log' }], finishedAt: 300 }, owner)).toBe(true);
    const done = await Automations.getRun(r._id, w._id);
    expect(done?.status).toBe('done');
    expect(done?.log.map((l) => l.kind)).toEqual(['delay', 'action']);
  });

  it('a schedule is claimed once, and failures in a row pause the workflow', async () => {
    const { Automations } = await import('../../db/repositories/AutomationRepository');
    const w = await Automations.create({ serverId: server, name: 'Daily', createdBy: user, definition: def('x', { type: 'schedule', everyMinutes: 15 }) });
    await Automations.setPaused(w._id, server, false, null, 500);
    expect((await Automations.dueSchedules(600)).some((x) => x._id === w._id)).toBe(true);
    const claims = await Promise.all([Automations.claimSchedule(w._id, 500, 1500), Automations.claimSchedule(w._id, 500, 1500)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    for (let i = 0; i < 2; i++) expect((await Automations.recordOutcome(w._id, true, 3)).paused).toBe(false);
    expect((await Automations.recordOutcome(w._id, true, 3)).paused).toBe(true);
    expect(await Automations.get(w._id, server)).toMatchObject({ paused: true, pauseReason: 'FAILURES', nextRunAt: null });
  });

  it('keeps the newest runs only, and everything goes with the community', async () => {
    const { Automations } = await import('../../db/repositories/AutomationRepository');
    const w = await Automations.create({ serverId: server, name: 'Many', createdBy: user, definition: def('x') });
    for (let i = 0; i < 5; i++) {
      const r = await Automations.startRun({ workflowId: w._id, serverId: server, version: 1, triggerType: 'manual', test: false,
        state: { pc: 0, vars: {}, steps: 0, actions: 0, delays: 0, waited: 0 }, context: { trigger: {}, roles: [], memberId: null, messageId: null, channelId: null },
        startedBy: null, startedAt: 1000 + i });
      await Automations.updateRun(r._id, { status: 'done', state: r.state, log: [], finishedAt: 2000 + i });
    }
    await Automations.prune(w._id, 3);
    expect((await Automations.runs(w._id)).map((r) => r.startedAt)).toEqual([1004, 1003, 1002]);
    await c.query('DELETE FROM servers WHERE _id = $1', [server]);
    const { rows } = await c.query('SELECT count(*)::int AS n FROM automation_workflows WHERE "serverId" = $1', [server]);
    expect(rows[0].n).toBe(0);
    await c.query(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, 'auto', $2, 1)`, [server, user]);
  });
});
