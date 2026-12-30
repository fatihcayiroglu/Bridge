// The public status route, the incident routes of staff and the subscription (D10-39-01, -07, -08, -09), with the
// repository and the service's own checks in memory: who may write, what the public sees, who is told.
import express from 'express';
import request from 'supertest';
import type { Incident } from '../lib/incidents';

let incidents: Incident[] = [];
const subs = new Set<string>();
const adminLog: unknown[] = [];
const staff = new Map<string, string[]>();
let dbUp = true;
let storageUp = true;
let workers = { workers: 0, healthy: 0 };
let draining = false;
let unreadable = false;
let seq = 0;

jest.mock('../db/repositories/IncidentsRepository', () => ({
  Incidents: {
    open: async (by: string, o: Record<string, unknown>, now = Date.now()) => {
      const row = { id: `inc${++seq}`, title: o.title, severity: o.severity, stage: o.stage, parts: o.parts, maintenance: o.maintenance,
        updates: [{ at: now, stage: o.stage, text: o.text }], postmortem: null, startedAt: now, resolvedAt: null, updatedAt: now, createdBy: by } as unknown as Incident;
      incidents.push(row); return row;
    },
    shown: async () => { if (unreadable) throw new Error('down'); return incidents; },
    list: async (limit: number, before?: number) => incidents.filter((i) => !before || i.startedAt < before).slice(0, limit),
    addUpdate: async (id: string, stage: Incident['stage'], text: string) => {
      const i = incidents.find((x) => x.id === id);
      if (!i) return { ok: false, why: 'missing' };
      if (i.stage === 'resolved') return { ok: false, why: 'resolved' };
      if (i.updates.length >= 2 && text === 'full') return { ok: false, why: 'full' };
      i.updates.push({ at: Date.now(), stage, text }); i.stage = stage; if (stage === 'resolved') i.resolvedAt = Date.now();
      return { ok: true, value: i };
    },
    setPostmortem: async (id: string, text: string | null) => {
      const i = incidents.find((x) => x.id === id);
      if (!i) return { ok: false, why: 'missing' };
      if (i.stage !== 'resolved') return { ok: false, why: 'resolved' };
      i.postmortem = text; return { ok: true, value: i };
    },
    subscribed: async (id: string) => subs.has(id),
    subscribe: async (id: string) => { subs.add(id); },
    unsubscribe: async (id: string) => { subs.delete(id); },
    subscribers: async (after = '', limit = 1000) => [...subs].sort().filter((id) => id > after).slice(0, Math.min(limit, 2)),
  },
}));
jest.mock('../routes/health', () => ({
  pingDb: async () => { if (!dbUp) throw new Error('db down'); },
  pingStorage: async () => { if (!storageUp) throw new Error('storage down'); },
}));
jest.mock('../socket/handlers/mediasoup/workers', () => ({ getWorkerStats: async () => workers }));
jest.mock('../lib/nodeDraining', () => ({ isNodeDraining: () => draining }));
jest.mock('../db/repositories', () => ({ Auth: { insertAdminLog: async (row: unknown) => { adminLog.push(row); } } }));
jest.mock('../lib/adminAuthority', () => ({
  authorityOf: async (id: string) => (staff.has(id) ? { userId: id, owner: false, capabilities: new Set(staff.get(id)), roles: [] } : null),
}));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    req.user = { id, username: id };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import { statusRouter, adminIncidentsRouter, tellSubscribers, _forgetCheck } from '../routes/status';

const told: Array<[string | string[], string, unknown]> = [];
const app = express();
app.use(express.json());
app.set('io', { to: (room: string | string[]) => ({ emit: (event: string, data: unknown) => told.push([room, event, data]) }) });
app.use('/status', statusRouter);
app.use('/admin', adminIncidentsRouter);

const as = (who: string | null, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
  const r = request(app)[method](path);
  if (who) r.set('x-test-user', who);
  return body === undefined ? r : r.send(body);
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  incidents = []; subs.clear(); adminLog.length = 0; told.length = 0; staff.clear();
  dbUp = true; storageUp = true; workers = { workers: 0, healthy: 0 }; draining = false; unreadable = false;
  staff.set('ops', ['infrastructure.read', 'incidents.manage']);
  staff.set('auditor', ['infrastructure.read']);
  _forgetCheck();
});

describe('GET /status', () => {
  it('needs no account and says every part is fine when it is', async () => {
    const res = await as(null, 'get', '/status').expect(200);
    expect(res.body).toMatchObject({ status: 'operational', parts: { messaging: 'operational', voice: 'operational', media: 'operational', 'sign-in': 'operational' }, incidents: [], incidentsKnown: true });
    expect(res.headers['cache-control']).toBe('public, max-age=15');
  });

  it('shows what the checks found, and asks again only after 15 s', async () => {
    dbUp = false; storageUp = false; workers = { workers: 2, healthy: 0 };
    const res = await as(null, 'get', '/status').expect(200);
    expect(res.body.parts).toEqual({ messaging: 'outage', 'sign-in': 'outage', media: 'outage', voice: 'outage' });
    expect(res.body.status).toBe('outage');
    dbUp = true; storageUp = true;
    expect((await as(null, 'get', '/status')).body.status).toBe('outage');
    _forgetCheck();
    workers = { workers: 2, healthy: 1 };
    expect((await as(null, 'get', '/status')).body.status).toBe('operational');
  });

  it('counts a draining node as not answering, and peer-to-peer voice as fine unless the media server is required', async () => {
    draining = true;
    expect((await as(null, 'get', '/status')).body.parts.messaging).toBe('outage');
    _forgetCheck(); draining = false;
    process.env.REQUIRE_SFU = 'true';
    try { expect((await as(null, 'get', '/status')).body.parts.voice).toBe('outage'); } finally { delete process.env.REQUIRE_SFU; }
  });

  it('says when it cannot read the incidents rather than showing none', async () => {
    unreadable = true;
    expect((await as(null, 'get', '/status')).body).toMatchObject({ incidents: [], incidentsKnown: false });
  });

  it('serves the Atom feed, and an error when the incidents cannot be read', async () => {
    await as('ops', 'post', '/admin/incidents', { title: 'Slow', severity: 'minor', parts: ['media'], text: 'Uploads are slow.' }).expect(201);
    const feed = await as(null, 'get', '/status/incidents.atom').expect(200);
    expect(feed.headers['content-type']).toMatch(/application\/atom\+xml/);
    expect(feed.text).toContain('[investigating] Slow');
    unreadable = true;
    await as(null, 'get', '/status/incidents.atom').expect(503);
  });
});

describe('incidents of staff', () => {
  it('only staff who manage incidents open them; readers only read', async () => {
    const body = { title: 'Calls drop', severity: 'critical', parts: ['voice'], text: 'Some calls drop.' };
    await as(null, 'post', '/admin/incidents', body).expect(401);
    await as('someone', 'post', '/admin/incidents', body).expect(403);
    await as('auditor', 'post', '/admin/incidents', body).expect(403);
    await as('ops', 'post', '/admin/incidents', { ...body, severity: 'x' }).expect(400).expect((r) => expect(r.body.field).toBe('severity'));
    const made = (await as('ops', 'post', '/admin/incidents', body).expect(201)).body;
    expect(made).toMatchObject({ title: 'Calls drop', stage: 'investigating', parts: ['voice'] });
    expect(made.createdBy).toBeUndefined();
    expect((await as('auditor', 'get', '/admin/incidents').expect(200)).body.incidents).toHaveLength(1);
    await as('auditor', 'get', `/admin/incidents?before=${made.startedAt}`).expect(200).expect((r) => expect(r.body.incidents).toHaveLength(0));
    await as('someone', 'get', '/admin/incidents').expect(403);
    expect((await as(null, 'get', '/status')).body.parts.voice).toBe('outage');
    expect(adminLog).toHaveLength(1);
  });

  it('adds updates until resolved, then takes only a postmortem', async () => {
    const made = (await as('ops', 'post', '/admin/incidents', { title: 'Late', severity: 'major', parts: ['messaging'], text: 'Late messages.' })).body;
    await as('ops', 'post', `/admin/incidents/${made.id}/updates`, { stage: 'weird', text: 'x' }).expect(400);
    await as('ops', 'post', '/admin/incidents/nope/updates', { stage: 'identified', text: 'x' }).expect(404);
    await as('ops', 'put', `/admin/incidents/${made.id}/postmortem`, { text: 'Too soon' }).expect(409);
    await as('ops', 'post', `/admin/incidents/${made.id}/updates`, { stage: 'identified', text: 'A full disk.' }).expect(200);
    await as('ops', 'post', `/admin/incidents/${made.id}/updates`, { stage: 'monitoring', text: 'full' }).expect(409).expect((r) => expect(r.body.code).toBe('FULL'));
    const done = (await as('ops', 'post', `/admin/incidents/${made.id}/updates`, { stage: 'resolved', text: 'Fixed.' }).expect(200)).body;
    expect(done.stage).toBe('resolved');
    await as('ops', 'post', `/admin/incidents/${made.id}/updates`, { stage: 'monitoring', text: 'again' }).expect(409).expect((r) => expect(r.body.code).toBe('RESOLVED'));
    await as('ops', 'put', `/admin/incidents/${made.id}/postmortem`, { text: '' }).expect(400);
    await as('ops', 'put', '/admin/incidents/nope/postmortem', { text: 'x' }).expect(404);
    expect((await as('ops', 'put', `/admin/incidents/${made.id}/postmortem`, { text: 'The disk filled up.' }).expect(200)).body.postmortem).toBe('The disk filled up.');
    expect((await as('ops', 'put', `/admin/incidents/${made.id}/postmortem`, { text: null }).expect(200)).body.postmortem).toBeNull();
    expect((await as(null, 'get', '/status')).body.parts.messaging).toBe('operational');
  });
});

describe('being told of incidents', () => {
  it('is the person\'s own choice, and they are told in the app when an incident opens or changes', async () => {
    await as(null, 'get', '/status/subscription').expect(401);
    expect((await as('anna', 'get', '/status/subscription')).body).toEqual({ subscribed: false });
    expect((await as('anna', 'put', '/status/subscription')).body).toEqual({ subscribed: true });
    await as('ben', 'put', '/status/subscription');
    await as('cem', 'put', '/status/subscription');
    const made = (await as('ops', 'post', '/admin/incidents', { title: 'Down', severity: 'critical', parts: ['sign-in'], text: 'Cannot sign in.' })).body;
    await settle();
    expect(told.map(([room, event]) => [room, event])).toEqual([[['user:anna', 'user:ben'], 'status:incident'], [['user:cem'], 'status:incident']]);
    expect(told[0]![2]).toEqual({ id: made.id, title: 'Down', severity: 'critical', stage: 'investigating', parts: ['sign-in'], maintenance: false, at: made.updatedAt });
    expect((await as('anna', 'delete', '/status/subscription')).body).toEqual({ subscribed: false });
    told.length = 0;
    await as('ops', 'post', `/admin/incidents/${made.id}/updates`, { stage: 'resolved', text: 'Back.' });
    await settle();
    expect(told.flatMap(([room]) => room)).toEqual(['user:ben', 'user:cem']);
  });

  it('tells nobody without realtime, and a failure to tell does not fail the change', async () => {
    expect(await tellSubscribers(undefined, incidents[0] ?? ({} as Incident))).toBe(0);
    subs.add('anna');
    const broken = express();
    broken.use(express.json());
    broken.set('io', { to: () => ({ emit: () => { throw new Error('socket down'); } }) });
    broken.use('/admin', adminIncidentsRouter);
    await request(broken).post('/admin/incidents').set('x-test-user', 'ops')
      .send({ title: 'X', severity: 'minor', parts: ['media'], text: 'Y' }).expect(201);
    await settle();
  });
});
