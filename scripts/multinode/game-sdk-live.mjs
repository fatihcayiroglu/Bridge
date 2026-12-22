import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cluster } from './lib/cluster.mjs';
import { connectSocket, csrfToken, makeServer, mutate, nextEvent, register, request } from './lib/client.mjs';
import { createGameClient } from '../game-sdk-example.mjs';

const workDir = process.argv[2];
if (!workDir) throw new Error('Pass a fresh disposable multi-node lab directory');
const cluster = new Cluster({ nodes: ['A', 'B'], workDir, env: { BRIDGE_GAME_SDK: '1' } });
const sockets = [];
const issued = [];
const root = '/api/v1/game-sdk/grants';
const settings = { gameId: 'live-check', scopes: ['presence:write', 'voice:party'], visibility: 'everyone', days: 2 };

function status(response, expected, label) {
  assert.equal(response.status, expected, label);
  return response.body;
}

async function account(base) {
  const user = await register(base, 'sdk');
  const signIn = status(await request(base, 'POST', '/api/login', { body: { username: user.username, password: user.password } }), 200, 'fixture login');
  return { ...user, token: signIn.token, proof: signIn.stepUp.grants };
}

async function issue(base, user, body = settings) {
  const response = await mutate(base, 'POST', root, user.token, body, { 'X-Bridge-Step-Up': user.proof['account-security'] });
  const grant = status(response, 201, 'grant creation');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  issued.push(grant.token, createHash('sha256').update(grant.token).digest('hex'));
  return grant;
}

async function sdkStatus(base, method, path, token, expected, body) {
  return status(await request(base, method, `/api/v1/sdk/${path}`, { token, body }), expected, `SDK ${method} ${path}`);
}

async function joinVoice(base, user, { serverId, channelId }) {
  const socket = await connectSocket(base, user.token);
  sockets.push(socket);
  const joined = nextEvent(socket, 'voice:joined', data => data?.channelId === channelId);
  socket.emit('voice:join', { channelId, serverId, requestId: `join-${user.id}` });
  assert.ok(await joined, 'fixture voice membership');
}

try {
  await cluster.up({ nodes: [] });
  await cluster.startNode('A');
  await cluster.startNode('B', { BRIDGE_GAME_SDK: '0' });
  const base = cluster.nodeUrl('A');
  const disabled = cluster.nodeUrl('B');
  const owner = await account(base);
  const member = await account(base);
  const outsider = await account(base);

  status(await request(disabled, 'GET', root, { token: owner.token }), 404, 'disabled grant management');
  await sdkStatus(disabled, 'GET', 'me', undefined, 404);
  status(await request(base, 'POST', root, { token: owner.token, body: settings }), 403, 'CSRF');
  const csrf = await csrfToken(base, owner.token);
  const noProof = status(await request(base, 'POST', root, { token: owner.token, csrf, body: settings }), 403, 'fresh proof');
  assert.equal(noProof.error, 'STEP_UP_REQUIRED');
  status(await request(base, 'GET', root), 401, 'grant management authentication');
  const first = await issue(base, owner);
  const presenceOnly = await issue(base, owner, { ...settings, scopes: ['presence:write'], visibility: 'hidden' });
  const foreign = await issue(base, outsider);
  const list = status(await request(base, 'GET', root, { token: owner.token }), 200, 'active grants');
  assert.equal(list.grants.length, 2);
  assert.ok(!/bsdk_|tokenHash|tokenVersion/.test(JSON.stringify(list)));
  const grantId = first.grant.id;
  assert.match(grantId, /^[a-f0-9-]{36}$/);
  assert.equal(cluster.psql(`SELECT "tokenHash" FROM game_sdk_grants WHERE _id = '${grantId}'`).trim(), issued[1]);
  const client = createGameClient(base, first.token);
  assert.equal((await client.grant()).grant.id, grantId);
  await sdkStatus(base, 'GET', 'me', owner.token, 401);
  status(await request(base, 'GET', root, { token: first.token }), 401, 'SDK token is not a session');
  await sdkStatus(base, 'GET', 'voice', presenceOnly.token, 403);
  status(await mutate(base, 'DELETE', `${root}/${grantId}`, outsider.token), 404, 'foreign revoke');
  console.log('PASS default-off routes, authentication, CSRF, real step-up, scope, storage and revoke ownership');

  const { serverId } = await makeServer(base, owner, [member]);
  const voice = status(await mutate(base, 'POST', `/api/servers/${serverId}/channels`, owner.token, { name: 'sdk-voice', type: 'voice' }), 201, 'voice channel');
  const channelId = voice._id ?? voice.id;
  await joinVoice(base, owner, { serverId, channelId });
  await joinVoice(disabled, member, { serverId, channelId });
  assert.deepEqual(await client.voice(), { inVoice: true, channelId, participants: 2 });
  assert.deepEqual(await createGameClient(base, foreign.token).voice(), { inVoice: false, channelId: null, participants: 0 });
  await client.setPresence({ state: 'In a match', partyId: 'private-party', partySize: 2, partyMax: 4 });
  const lookup = async viewer => status(await mutate(base, 'POST', '/api/v1/game-activity/lookup', viewer.token, { userIds: [owner.id] }), 200, 'presence lookup').activities;
  const visible = (await lookup(member))[owner.id];
  assert.equal(visible?.state, 'In a match');
  assert.ok(!JSON.stringify(visible).includes('private-party'));
  assert.deepEqual(await lookup(outsider), {});
  const hiddenClient = createGameClient(base, presenceOnly.token);
  await hiddenClient.setPresence({ state: 'Private match' });
  await client.clearPresence();
  assert.deepEqual(await lookup(member), {});
  const own = status(await request(base, 'GET', '/api/v1/game-activity/me', { token: owner.token }), 200, 'own activity');
  assert.equal(own.activity.presence.state, 'Private match');
  assert.ok(!JSON.stringify(own).includes('sdkGrantId'));
  console.log('PASS example client, cross-node voice roster, distinct account counts and visibility isolation');

  const exportResponse = await request(base, 'GET', '/api/account/export', { token: owner.token, headers: { 'X-Bridge-Step-Up': owner.proof['sensitive-export'] } });
  const exported = status(exportResponse, 200, 'personal export');
  assert.equal(exported.data.gameGrants.length, 2);
  assert.ok(!issued.some(secret => JSON.stringify(exported).includes(secret)));
  await hiddenClient.clearPresence();
  status(await mutate(base, 'DELETE', `${root}/${presenceOnly.grant.id}`, owner.token), 200, 'own revoke');
  await sdkStatus(base, 'GET', 'me', presenceOnly.token, 401);
  cluster.psql(`UPDATE game_sdk_grants SET "createdAt"=1, "expiresAt"=86400001 WHERE _id = '${grantId}'`);
  await sdkStatus(base, 'GET', 'me', first.token, 401);
  const fresh = await issue(base, owner);
  status(await mutate(disabled, 'POST', '/api/logout-all', owner.token, {}), 200, 'logout everywhere on another node');
  await sdkStatus(base, 'GET', 'me', fresh.token, 401);
  status(await mutate(disabled, 'DELETE', '/api/account', outsider.token, { confirm: 'DELETE', password: outsider.password }), 200, 'account deletion');
  await sdkStatus(base, 'GET', 'me', foreign.token, 401);
  assert.match(foreign.grant.id, /^[a-f0-9-]{36}$/);
  assert.equal(cluster.psql(`SELECT count(*) FROM game_sdk_grants WHERE _id = '${foreign.grant.id}'`).trim(), '0');
  const limited = await account(base);
  const limitedFirst = await issue(base, limited);
  const limitedSecond = await issue(base, limited);
  for (let index = 0; index < 30; index++) await sdkStatus(base, 'GET', 'me', limitedFirst.token, 200);
  const refusal = await request(disabled, 'GET', '/api/v1/sdk/me', { token: limitedSecond.token });
  assert.equal(refusal.status, 404, 'disabled node never consumes SDK quota');
  const over = await request(base, 'GET', '/api/v1/sdk/me', { token: limitedSecond.token });
  assert.equal(over.status, 429, 'quota shared by both grants');
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  const logs = ['A', 'B'].map(node => readFileSync(join(cluster.logs, `node-${node}.log`), 'utf8')).join('\n');
  assert.ok(!issued.some(secret => logs.includes(secret)), 'SDK credentials absent from server logs');
  console.log('PASS export allowlist, expiry, explicit revoke, logout everywhere, account deletion, shared quota and token secrecy');
} finally {
  for (const socket of sockets) socket.close();
  await cluster.down();
  console.log('GAME_SDK_LAB_TEARDOWN=0');
}
