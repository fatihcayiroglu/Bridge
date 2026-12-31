// D10-05-45: Bridge channels linked to Matrix rooms as an application service: only the homeserver may call it,
// a transaction is taken once, what Matrix says goes through moderation, and Bridge messages are said by the bot.
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../lib/logger', () => ({ __esModule: true, default: logger }));
jest.mock('../jobs/ircLinks', () => ({
  ircSink: () => ({ refused: async () => false, write: async () => undefined }),
}));

import express from 'express';
import request from 'supertest';

import { MatrixLinks, readMatrixConfig, registrationYaml } from '../lib/matrix/appservice';
import type { Fetch, MatrixConfig } from '../lib/matrix/appservice';
import type { IrcSink } from '../lib/irc/links';
import { matrixAppServiceRouter, relayToMatrix, startMatrixLinks, stopMatrixLinks } from '../jobs/matrixLinks';

const AS = 'a'.repeat(40);
const HS = 'h'.repeat(40);
const env = (c: Record<string, unknown>, extra: Record<string, string> = {}) => ({
  BRIDGE_MATRIX_LINKS: JSON.stringify(c), MATRIX_AS: AS, MATRIX_HS: HS, ...extra,
});
const good = {
  homeserver: 'https://matrix.example.org/', serverName: 'example.org', botLocalpart: 'bridge',
  asTokenEnv: 'MATRIX_AS', hsTokenEnv: 'MATRIX_HS',
  links: [{ serverId: 's1', channelId: 'c1', roomId: '!room:example.org' }],
};

describe('the operator\'s configuration', () => {
  it('is off without it, and read with the tokens from variables of their own', () => {
    expect(readMatrixConfig({})).toBeNull();
    expect(readMatrixConfig(env(good))).toEqual({
      homeserver: 'https://matrix.example.org', serverName: 'example.org', botLocalpart: 'bridge',
      asToken: AS, hsToken: HS, local: false, links: good.links,
    });
  });

  it('refuses the whole of a configuration that is wrong in any part', () => {
    expect(() => readMatrixConfig({ BRIDGE_MATRIX_LINKS: '{' })).toThrow('not JSON');
    expect(() => readMatrixConfig(env({ ...good, homeserver: 'not a url' }))).toThrow('address');
    expect(() => readMatrixConfig(env({ ...good, homeserver: 'http://matrix.example.org' }))).toThrow('https');
    expect(readMatrixConfig(env({ ...good, homeserver: 'http://127.0.0.1:8008', local: true }))?.local).toBe(true);
    expect(() => readMatrixConfig(env({ ...good, serverName: 'bad name' }))).toThrow('serverName');
    expect(() => readMatrixConfig(env({ ...good, botLocalpart: 'Bad Bot' }))).toThrow('botLocalpart');
    expect(() => readMatrixConfig(env({ ...good, asTokenEnv: 'lower' }))).toThrow('names no variable');
    expect(() => readMatrixConfig(env(good, { MATRIX_AS: 'short' }))).toThrow('32 characters');
    expect(() => readMatrixConfig(env({ ...good, hsTokenEnv: 'MATRIX_AS' }))).toThrow('differ');
    expect(() => readMatrixConfig(env({ ...good, links: [] }))).toThrow('no links');
    expect(() => readMatrixConfig(env({ ...good, links: [{ serverId: 's', channelId: 'c', roomId: '#alias:example.org' }] }))).toThrow('room id');
    expect(() => readMatrixConfig(env({ ...good, links: [{ serverId: '', channelId: 'c', roomId: '!r:example.org' }] }))).toThrow('server and a channel');
    expect(() => readMatrixConfig(env({ ...good, links: [good.links[0], { ...good.links[0], roomId: '!other:example.org' }] }))).toThrow('twice');
  });

  it('gives the homeserver a registration that claims the bot alone', () => {
    const yaml = registrationYaml(readMatrixConfig(env(good)) as MatrixConfig, 'https://bridge.example.org/_matrix/app/v1');
    expect(yaml).toContain('sender_localpart: "bridge"');
    expect(yaml).toContain('regex: "@bridge:example\\\\.org"');
    expect(yaml).toContain('aliases: []');
    expect(yaml).toContain('rooms: []');
    expect(yaml).toContain(`as_token: "${AS}"`);
  });
});

function links(fetch: Fetch, sink?: Partial<IrcSink>, logs: string[] = []) {
  const written: Array<Record<string, string>> = [];
  const full: IrcSink = {
    refused: async () => false,
    write: async (input) => { written.push(input); },
    ...sink,
  };
  const l = new MatrixLinks(readMatrixConfig(env(good)) as MatrixConfig, full, { log: (e) => logs.push(e) }, fetch);
  return { l, written };
}

const event = (body: string, extra: Record<string, unknown> = {}) => ({
  type: 'm.room.message', room_id: '!room:example.org', sender: '@ada:example.org', event_id: '$e',
  content: { msgtype: 'm.text', body }, ...extra,
});

describe('what Matrix says', () => {
  const none: Fetch = async () => ({ ok: true, status: 200 });

  it('is written into the linked channel, a transaction once', async () => {
    const { l, written } = links(none);
    await l.transaction('t1', { events: [event('hello'), event('waves', { content: { msgtype: 'm.emote', body: 'waves' } })] });
    await l.transaction('t1', { events: [event('hello')] });
    expect(written).toEqual([
      { network: 'example.org', serverId: 's1', channelId: 'c1', nick: 'ada', content: 'hello' },
      { network: 'example.org', serverId: 's1', channelId: 'c1', nick: 'ada', content: '*ada waves*' },
    ]);
  });

  it('is not written when it is the bot\'s own, another room\'s, encrypted, not text or empty', async () => {
    const { l, written } = links(none);
    await l.transaction('t2', {
      events: [
        event('loop', { sender: '@bridge:example.org' }),
        event('elsewhere', { room_id: '!other:example.org' }),
        { type: 'm.room.encrypted', room_id: '!room:example.org', sender: '@ada:example.org', content: {} },
        event('pic', { content: { msgtype: 'm.image', body: 'pic.png' } }),
        event('   '),
        { type: 'm.room.message' },
      ],
    });
    await l.transaction('t3', null);
    expect(written).toEqual([]);
  });

  it('is not written when moderation refuses it or cannot answer', async () => {
    const logs: string[] = [];
    const refused = links(none, { refused: async () => true }, logs);
    await refused.l.transaction('t4', { events: [event('bad')] });
    const failing = links(none, { refused: async () => { throw new Error('down'); } }, logs);
    await failing.l.transaction('t5', { events: [event('any')] });
    expect(refused.written).toEqual([]);
    expect(failing.written).toEqual([]);
    expect(logs).toEqual(['matrix.in.refused', 'matrix.in.failed']);
  });

  it('remembers only the last thousand transactions', async () => {
    const { l, written } = links(none);
    await l.transaction('first', { events: [event('one')] });
    for (let i = 0; i < 1000; i += 1) await l.transaction(`t${i}`, { events: [] });
    await l.transaction('first', { events: [event('one')] });
    expect(written).toHaveLength(2);
  });

  it('knows the homeserver by its token only', () => {
    const { l } = links(none);
    expect(l.fromHomeserver(`Bearer ${HS}`, undefined)).toBe(true);
    expect(l.fromHomeserver(undefined, HS)).toBe(true);
    expect(l.fromHomeserver(`Bearer ${AS}`, undefined)).toBe(false);
    expect(l.fromHomeserver('Bearer short', undefined)).toBe(false);
    expect(l.fromHomeserver(undefined, undefined)).toBe(false);
  });
});

describe('a Bridge message', () => {
  it('is said by the bot in the linked room, with the speaker\'s name', async () => {
    const calls: Array<[string, { method: string; headers: Record<string, string>; body?: string }]> = [];
    const { l } = links(async (url, init) => { calls.push([url, init]); return { ok: true, status: 200 }; });
    expect(await l.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', displayName: 'Ada', content: 'hello', type: 'normal' })).toBe(1);
    const [url, init] = calls[0];
    expect(url).toMatch(/^https:\/\/matrix\.example\.org\/_matrix\/client\/v3\/rooms\/!room%3Aexample\.org\/send\/m\.room\.message\/bridge-\d+-1$/);
    expect(init.method).toBe('PUT');
    expect(init.headers.authorization).toBe(`Bearer ${AS}`);
    expect(JSON.parse(init.body as string)).toEqual({ msgtype: 'm.text', body: 'Ada: hello' });
    await l.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', username: 'ada', content: 'again' });
    expect(calls[1][0]).not.toBe(calls[0][0]);
  });

  it('is not relayed when it came from Matrix, is elsewhere, empty, a file or encrypted', async () => {
    const fetch = jest.fn(async () => ({ ok: true, status: 200 }));
    const { l } = links(fetch);
    for (const m of [
      { serverId: 's1', channelId: 'c1', userId: 'matrix:example.org', content: 'loop' },
      { serverId: 's1', channelId: 'c2', userId: 'u1', content: 'other' },
      { serverId: 's2', channelId: 'c1', userId: 'u1', content: 'other server' },
      { serverId: 's1', channelId: 'c1', userId: 'u1', content: '  ' },
      { serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x', type: 'file' },
      { serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x', type: 'e2ee' },
    ]) expect(await l.relayOut(m)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('counts what the homeserver refused or could not be reached for', async () => {
    const logs: string[] = [];
    const refused = links(async () => ({ ok: false, status: 403 }), {}, logs);
    expect(await refused.l.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x' })).toBe(0);
    const down = links(async () => { throw new Error('unreachable'); }, {}, logs);
    expect(await down.l.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x' })).toBe(0);
    expect(logs).toEqual(['matrix.out.refused', 'matrix.out.failed']);
  });

  it('the bot joins the linked rooms, and says which it could not', async () => {
    const logs: string[] = [];
    const calls: string[] = [];
    const ok = links(async (url) => { calls.push(url); return { ok: true, status: 200 }; }, {}, logs);
    expect(await ok.l.joinRooms()).toBe(1);
    expect(calls).toEqual(['https://matrix.example.org/_matrix/client/v3/join/!room%3Aexample.org']);
    expect(await links(async () => ({ ok: false, status: 403 }), {}, logs).l.joinRooms()).toBe(0);
    expect(await links(async () => { throw new Error('x'); }, {}, logs).l.joinRooms()).toBe(0);
    expect(logs).toEqual(['matrix.join.refused', 'matrix.join.failed']);
  });
});

describe('the routes the homeserver calls', () => {
  const app = express();
  app.use(express.json());
  app.use('/_matrix/app/v1', matrixAppServiceRouter());
  afterEach(() => stopMatrixLinks());

  it('answer nothing while no links run', async () => {
    await request(app).put('/_matrix/app/v1/transactions/1').send({ events: [] }).expect(404);
    expect(startMatrixLinks(null, {})).toBeNull();
    expect(startMatrixLinks(null, { BRIDGE_MATRIX_LINKS: '{' })).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'matrix.config_refused' }), 'Matrix links not started');
    relayToMatrix({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x' });
  });

  it('answer the homeserver alone, and take its transactions', async () => {
    const calls: string[] = [];
    const started = startMatrixLinks(null, env(good), async (url) => { calls.push(url); return { ok: true, status: 200 }; });
    expect(started?.botId).toBe('@bridge:example.org');
    await request(app).put('/_matrix/app/v1/transactions/1').send({ events: [] }).expect(401);
    await request(app).put('/_matrix/app/v1/transactions/1').set('authorization', `Bearer ${AS}`).send({ events: [] }).expect(403);
    await request(app).put('/_matrix/app/v1/transactions/1').set('authorization', `Bearer ${HS}`).send({ events: [event('hi')] }).expect(200, {});
    await request(app).put(`/_matrix/app/v1/transactions/2?access_token=${HS}`).send({ events: [] }).expect(200);
    await request(app).get('/_matrix/app/v1/users/@someone:example.org').set('authorization', `Bearer ${HS}`).expect(404);
    await request(app).get('/_matrix/app/v1/rooms/%23alias:example.org').set('authorization', `Bearer ${HS}`).expect(404);
    await request(app).post('/_matrix/app/v1/ping').set('authorization', `Bearer ${HS}`).send({}).expect(200);
    relayToMatrix({ serverId: 's1', channelId: 'c1', userId: 'u1', displayName: 'Ada', content: 'out' });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.includes('/join/'))).toBe(true);
    expect(calls.some((c) => c.includes('/send/m.room.message/'))).toBe(true);
  });

  it('ask the homeserver to send a transaction again when it could not be taken', async () => {
    const started = startMatrixLinks(null, env(good), async () => ({ ok: true, status: 200 }));
    jest.spyOn(started as MatrixLinks, 'transaction').mockRejectedValueOnce(new Error('db down'));
    await request(app).put('/_matrix/app/v1/transactions/9').set('authorization', `Bearer ${HS}`).send({ events: [] }).expect(500);
  });
});
