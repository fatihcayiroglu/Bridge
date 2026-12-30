// Real PostgreSQL: the delivery of an encrypted conversation, over HTTP, with two people and three devices.
import express from 'express';
import request from 'supertest';
import { Auth, Dms, E2ee, GroupDms, Social } from '../../db/repositories';
import { makeRefreshToken, makeToken } from '../../middleware/auth';
import router, { MAX_SEALED_FILE } from '../../routes/e2ee';
import { errorHandler } from '../../middleware/errorHandler';

const db = require('../../db/loader').default;

if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the delivery tests');

const [A, B, C] = ['pgt-e2ee-a', 'pgt-e2ee-b', 'pgt-e2ee-c'] as const;
const DM = Dms.buildDmId(A, B);
const GROUP = 'pgt-e2ee-group';
const seal = (text: string) => Buffer.from(text).toString('base64');
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
  (await db._pool.query(sql, params)).rows;

const emitted: Array<{ room: string; event: string; data: unknown }> = [];
const app = express();
app.set('io', { to: (room: string) => ({ emit: (event: string, data: unknown) => emitted.push({ room, event, data }) }) });
app.use(express.json(), router, errorHandler);

interface Device { user: string; sid: string; id: string; token: string }
const device = (user: string, n: number): Device => {
  const sid = `${user}-sid-${n}`;
  return { user, sid, id: `${n}`.repeat(32), token: makeToken({ _id: user, username: user, tokenVersion: 0 }, sid) };
};
const [a1, b2, b3, c4] = [device(A, 1), device(B, 2), device(B, 3), device(C, 4)];
const ask = (from: Device, method: 'get' | 'put' | 'post' | 'delete', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${from.token}`).set('X-Bridge-Device', from.id).send(body);
const register = (d: Device, packages: string[] = [], lastResort: string | null = null) =>
  ask(d, 'put', `/devices/${d.id}`, { packages: packages.map(seal), lastResort: lastResort && seal(lastResort) });
const [G1, G2] = ['a'.repeat(32), 'b'.repeat(32)] as const;
const change = (from: Device, epoch: number, id: string, to: Device[], more: object = {}) =>
  ask(from, 'post', `/conversations/${DM}/log`, {
    group: G1, epoch, id, bytes: seal(id),
    change: { welcome: to.length ? seal(`welcome ${id}`) : null, devices: to.map((d) => d.id) }, ...more,
  });
const message = (from: Device, epoch: number, id: string, conversation = DM) =>
  ask(from, 'post', `/conversations/${conversation}/log`, { group: G1, epoch, id, bytes: seal(id), change: null });

describe('real PostgreSQL: delivery of encrypted conversations', () => {
  const clear = async () => {
    await q('DELETE FROM e2ee_conversations WHERE _id = ANY($1)', [[DM, GROUP]]);
    await q('DELETE FROM dm_messages WHERE "dmId" = $1', [DM]);
    await q('DELETE FROM dm_conversations WHERE _id = $1', [DM]);
    await q('DELETE FROM group_dm_members WHERE "groupId" = $1', [GROUP]);
    await q('DELETE FROM group_dm_messages WHERE "groupId" = $1', [GROUP]);
    await q('DELETE FROM group_dm_conversations WHERE _id = $1', [GROUP]);
    await q('DELETE FROM blocks WHERE "blockerId" = ANY($1)', [[A, B, C]]);
    await q('DELETE FROM users WHERE _id = ANY($1)', [[A, B, C]]);
    await q('DELETE FROM refresh_tokens WHERE "userId" = ANY($1)', [[A, B, C]]);
  };
  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    await clear();
    emitted.length = 0;
    for (const id of [A, B, C]) {
      await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$1,1)', [id]);
    }
    for (const d of [a1, b2, b3, c4]) {
      await makeRefreshToken({ _id: d.user, username: d.user, tokenVersion: 0 }, { sid: d.sid, client: 'desktop/linux' });
      expect((await register(d, ['one'], 'last')).status).toBe(200);
    }
    await Dms.findOrCreateConversation(A, B);
  });
  afterAll(clear);

  it('hands each key package out once, and the last resort when there is none', async () => {
    const take = async () => (await ask(a1, 'post', `/conversations/${DM}/packages`, { devices: [b2.id] })).body.packages;
    expect(await take()).toEqual([{ deviceId: b2.id, package: seal('one') }]);
    expect(await take()).toEqual([{ deviceId: b2.id, package: seal('last') }]);
    expect(await take()).toEqual([{ deviceId: b2.id, package: seal('last') }]);
    // Not to somebody outside, and not for a device outside.
    expect((await ask(c4, 'post', `/conversations/${DM}/packages`, { devices: [b2.id] })).status).toBe(404);
    expect((await ask(a1, 'post', `/conversations/${DM}/packages`, { devices: [c4.id] })).body.code).toBe('DEVICE_GONE');
  });

  it('puts messages in one order and passes them on as they are', async () => {
    expect((await message(a1, 0, 'early')).body.code).toBe('STALE');
    expect((await change(a1, 0, 'begin', [b2])).body).toEqual({ position: 1 });
    expect((await ask(b2, 'get', '/invitations')).body.invitations).toEqual([
      { conversationId: DM, position: 1, bytes: seal('welcome begin'), at: expect.any(Number) }]);
    expect((await ask(b3, 'get', '/invitations')).body.invitations).toEqual([]);
    expect((await message(b2, 1, 'hello')).body).toEqual({ position: 2 });
    // The answer was lost and it is sent again: it keeps its place.
    expect((await message(b2, 1, 'hello')).body).toEqual({ position: 2 });
    const { body } = await ask(a1, 'get', `/conversations/${DM}/log?after=1`);
    expect(body).toEqual({
      lines: [{ position: 2, senderUser: B, senderDevice: b2.id, change: false, bytes: seal('hello'), at: expect.any(Number) }],
      state: { group: G1, epoch: 1, head: 2, since: 1 },
    });
    expect(emitted.filter((e) => e.event === 'e2ee:log').map((e) => [e.room, e.data])).toEqual([
      [`user:${A}`, { conversationId: DM, position: 1 }], [`user:${B}`, { conversationId: DM, position: 1 }],
      [`user:${A}`, { conversationId: DM, position: 2 }], [`user:${B}`, { conversationId: DM, position: 2 }]]);
    expect(await Dms.countUnread(DM, A)).toBe(1);
    expect(await Dms.countUnread(DM, B)).toBe(0);
    await ask(b2, 'delete', `/invitations/${DM}`);
    expect((await ask(b2, 'get', '/invitations')).body.invitations).toEqual([]);
  });

  it('lets one of several changes through, however close they come', async () => {
    const answers = await Promise.all([change(a1, 0, 'from-a', [b2]), change(b2, 0, 'from-b', [a1], { group: G2 })]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const state = await E2ee.findState(DM);
    expect(state).toMatchObject({ epoch: 1, head: 1 });
    const again = await Promise.all([1, 2, 3, 4].map((n) => change(a1, 1, `c${n}`, [], { group: state?.group })));
    expect(again.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(await E2ee.findState(DM)).toMatchObject({ epoch: 2, head: 2 });
    const many = await Promise.all([...'abcdefgh'].map((n) =>
      ask(n < 'e' ? a1 : b2, 'post', `/conversations/${DM}/log`, { group: state?.group, epoch: 2, id: n, bytes: seal(n), change: null })));
    expect(many.map((r) => r.body.position).sort((x, y) => x - y)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('begins anew only by naming what is given up', async () => {
    await change(a1, 0, 'begin', [b2]);
    const anew = (replaces: string | null) => ask(b3, 'post', `/conversations/${DM}/log`, {
      group: G2, epoch: 0, id: 'anew', bytes: seal('anew'), change: { welcome: seal('w'), devices: [a1.id], replaces },
    });
    expect((await anew(null)).body).toMatchObject({ code: 'STALE', state: { group: G1, epoch: 1, head: 1 } });
    expect((await anew(G2)).status).toBe(409);
    expect((await anew(G1)).body).toEqual({ position: 2 });
    expect(await E2ee.findState(DM)).toEqual({ group: G2, epoch: 1, head: 2, since: 2 });
    expect((await message(b2, 1, 'to-the-old-one')).body.code).toBe('STALE');
    expect((await ask(b2, 'get', '/invitations')).body.invitations).toEqual([]);
  });

  it('takes nothing readable once it is encrypted', async () => {
    const said = { dmId: DM, userId: A, displayName: A, content: 'readable' };
    await Dms.insertMessage(said);
    await change(a1, 0, 'begin', [b2]);
    await expect(Dms.insertMessage(said)).rejects.toMatchObject({ status: 409, code: 'ENCRYPTED_CONVERSATION' });
    expect(await q('SELECT content FROM dm_messages WHERE "dmId" = $1', [DM])).toEqual([{ content: 'readable' }]);
  });

  it('ends for a device with its session, and for a person with blocking', async () => {
    await change(a1, 0, 'begin', [b2]);
    await Auth.endSession(B, b2.sid);
    expect((await ask(b2, 'get', `/conversations/${DM}/log`)).status).toBe(401);
    const { body } = await ask(a1, 'get', `/conversations/${DM}`);
    // Somebody else's device shows no more than its id.
    expect(body.devices.filter((d: { userId: string }) => d.userId === B)).toEqual([{ id: b3.id, userId: B }]);
    expect((await change(a1, 1, 'add-ended', [b2])).body.code).toBe('DEVICE_GONE');
    // Another account cannot speak as this device, nor take its place.
    expect((await ask({ ...b3, id: a1.id }, 'get', '/invitations')).body.code).toBe('UNKNOWN_DEVICE');
    expect((await register({ ...b3, id: a1.id })).body.code).toBe('DEVICE_TAKEN');
    // The installation signs in again and goes on as the same device.
    expect((await register({ ...b3, id: b2.id })).status).toBe(200);
    await Social.insertBlock(B, A);
    expect((await message(a1, 1, 'blocked')).body.code).toBe('BLOCKED');
  });

  it('goes on as the same device when the client was started again, and only for the same account', async () => {
    // The session before was never ended: the computer was simply switched off.
    const restarted = { ...b3, id: b2.id };
    expect((await register(restarted)).status).toBe(200);
    expect((await ask(restarted, 'get', '/invitations')).status).toBe(200);
    expect((await ask(b2, 'get', '/invitations')).body.code).toBe('UNKNOWN_DEVICE');
    expect((await register({ ...c4, id: b2.id })).body.code).toBe('DEVICE_TAKEN');
    expect((await ask(restarted, 'get', '/invitations')).status).toBe(200);
  });

  it('serves the present members of a group and nobody else', async () => {
    await q('INSERT INTO group_dm_conversations (_id,name,"ownerId","createdAt","lastMessageAt") VALUES ($1,$1,$2,1,1)', [GROUP, A]);
    for (const id of [A, C]) await GroupDms.addMember(GROUP, id);
    const begin = { group: G1, epoch: 0, id: 'g', bytes: seal('g'), change: { welcome: seal('w'), devices: [c4.id] } };
    expect((await ask(a1, 'post', `/conversations/${GROUP}/log`, begin)).status).toBe(200);
    expect((await ask(c4, 'get', `/conversations/${GROUP}/log`)).body.lines).toHaveLength(1);
    await expect(GroupDms.insertMessage({ groupId: GROUP, userId: A, displayName: A, content: 'x', type: 'normal' })).rejects.toThrow();
    await GroupDms.insertMessage({ groupId: GROUP, userId: 'system', displayName: 'Bridge', content: 'left', type: 'system' });
    await q('DELETE FROM group_dm_members WHERE "groupId" = $1 AND "userId" = $2', [GROUP, C]);
    expect((await ask(c4, 'get', `/conversations/${GROUP}/log`)).status).toBe(404);
    expect((await message(c4, 1, 'after-leaving', GROUP)).status).toBe(404);
  });

  it('keeps sealed files for the people of an encrypted conversation', async () => {
    const sealed = Buffer.concat([Buffer.from('bridge-sealed-1\n'), Buffer.from([0, 255, 1, 2])]);
    const bring = (from: Device, bytes: Buffer, conversation = DM) =>
      ask(from, 'post', `/conversations/${conversation}/files`).set('Content-Type', 'application/octet-stream').send(bytes);
    const fetch = (from: Device, id: string) => ask(from, 'get', `/conversations/${DM}/files/${id}`);
    expect((await bring(a1, sealed)).body.code).toBe('NOT_ENCRYPTED');
    await change(a1, 0, 'begin', [b2]);
    // Readable bytes, an empty file and one that is too large are not taken; nor is one of a stranger.
    expect((await bring(a1, Buffer.from('%PDF-1.7 readable'))).body.code).toBe('NOT_SEALED');
    expect((await bring(a1, sealed.subarray(0, 16))).body.code).toBe('NOT_SEALED');
    expect((await bring(a1, Buffer.alloc(MAX_SEALED_FILE + 1))).body.code).toBe('TOO_LARGE');
    expect((await bring(c4, sealed)).status).toBe(404);
    const { body } = await bring(a1, sealed);
    const got = await fetch(b2, body.id);
    expect(got.body).toEqual(sealed);
    expect(got.headers).toMatchObject({
      'content-type': 'application/octet-stream', 'content-disposition': 'attachment',
      'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store',
    });
    expect((await fetch(c4, body.id)).status).toBe(404);
    expect((await fetch({ ...b2, id: a1.id }, body.id)).body.code).toBe('UNKNOWN_DEVICE');
    // Only who brought it takes it back.
    await ask(b2, 'delete', `/conversations/${DM}/files/${body.id}`);
    expect((await fetch(b2, body.id)).status).toBe(200);
    await ask(a1, 'delete', `/conversations/${DM}/files/${body.id}`);
    expect((await fetch(b2, body.id)).body.code).toBe('FILE_GONE');
  });

  it('gives a person no more room for files than there is, and forgets them with time', async () => {
    await change(a1, 0, 'begin', [b2]);
    const keep = (n: number) => E2ee.keepFile({
      id: `${n}`.repeat(32), conversationId: DM, userId: A, bytes: Buffer.alloc(40), quota: 100,
    });
    expect((await Promise.all([1, 2, 3].map(keep))).sort()).toEqual(['full', 'ok', 'ok']);
    await q('UPDATE e2ee_files SET "createdAt" = 5 WHERE "conversationId" = $1', [DM]);
    await E2ee.removeBefore(10);
    expect(await keep(4)).toBe('ok');
    await Social.insertBlock(B, A);
    expect((await ask(a1, 'post', `/conversations/${DM}/files`)).body.code).toBe('BLOCKED');
    await Social.removeBlock(B, A);
  });

  it('forgets old messages and says so to a device that needed them', async () => {
    await change(a1, 0, 'begin', [b2]);
    expect((await message(a1, 1, 'old')).body).toEqual({ position: 2 });
    await q('UPDATE e2ee_log SET "createdAt" = 5 WHERE "conversationId" = $1', [DM]);
    await message(a1, 1, 'new');
    await E2ee.removeBefore(10);
    expect((await ask(b2, 'get', `/conversations/${DM}/log?after=1`)).body.code).toBe('TOO_FAR_BEHIND');
    expect((await ask(b2, 'get', `/conversations/${DM}/log?after=2`)).body.lines).toHaveLength(1);
    expect((await ask(b2, 'get', `/conversations/${DM}/log?after=3`)).body.lines).toEqual([]);
  });
});
