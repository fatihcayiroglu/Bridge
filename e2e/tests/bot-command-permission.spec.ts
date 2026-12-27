// A command of a bot that asks for a permission, with a real server, a real bot connection and three people's rights:
// the bot is not told what the caller may do, so the server decides who reaches it.

import { test, expect } from '../helpers/apiTest';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import { apiRequest, createTestChannel, createTestServer, getTokens, joinServer, registerFreshUser } from '../helpers/bridge';
import { userIdOf } from '../helpers/prune-fixtures';
import { closeSockets, joinChannelConfirmed, openSocket, paceSends, waitForEvent } from '../helpers/socket';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const USE_BOT_COMMANDS = 1 << 21;
const BAN_MEMBERS = 1 << 5;
const ORDINARY = (1 << 0) | (1 << 8) | (1 << 15); // VIEW_CHANNELS, SEND_MESSAGES, READ_HISTORY
test.skip(({ browserName }) => browserName !== 'chromium', 'no page is involved: the same in every engine');

async function made<T>(answer: Promise<APIResponse>, what: string): Promise<T> {
  const res = await answer;
  expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true);
  return await res.json() as T;
}

test('an administrative command reaches its bot only from somebody who has the permission', async ({ request }) => {
  test.setTimeout(90_000);
  const owner = getTokens().alice;
  const api = <T>(method: string, path: string, body: unknown, token: string, what: string, ctx: APIRequestContext = request) =>
    made<T>(apiRequest(ctx, method, `${BASE}/api${path}`, body as Record<string, unknown>, token), what);

  const server = await createTestServer(request, owner, `Bot rights ${Date.now()}`);
  const serverId = String(server._id || server.id);
  const channel = await createTestChannel(request, owner, serverId, 'commands');
  const channelId = String(channel._id || channel.id);
  const member = await registerFreshUser(request, 'botrights');
  const memberId = userIdOf(member.token);
  expect(await joinServer(request, owner, member.token, serverId)).toBe(true);
  const { bot, token } = await api<{ bot: { _id: string }; token: string }>('POST', `/servers/${serverId}/bots`, { name: `rights-${Date.now()}` }, owner, 'bot');
  const register = (commands: unknown) => request.patch(`${BASE}/api/bots/me/slash-commands`, {
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' }, data: { commands },
  });
  expect((await register([{ name: 'ban', permission: 'EVERYTHING' }])).status()).toBe(400);
  expect((await register([{ name: 'ping' }, { name: 'ban', permission: 'BAN_MEMBERS' }])).status()).toBe(200);

  const role = await api<Record<string, unknown>>('POST', `/servers/${serverId}/roles`, { name: 'helper', permissions: ORDINARY | USE_BOT_COMMANDS }, owner, 'role');
  const roleId = String(role._id ?? (role.role as { _id?: string } | undefined)?._id);
  await api('POST', `/servers/${serverId}/members/${memberId}/roles`, { roleId }, owner, 'giving the role');

  const listener = await openSocket(token);
  const person = await openSocket(member.token);
  const heard: string[] = [];
  listener.on('message:new', (m: { content?: string }) => heard.push(String(m.content)));
  const listed = async () => (await api<{ commands: { name: string; botId: string }[] }>('GET', `/bots/commands?serverId=${serverId}`, undefined, member.token, 'commands'))
    .commands.filter((c) => c.botId === bot._id).map((c) => c.name);
  const say = async (content: string) => {
    await paceSends('botrights');
    const ackId = `bot-rights-${Date.now()}`;
    const ack = waitForEvent<{ ackId: string }>(person, 'message:ack', 15_000, (a) => a?.ackId === ackId);
    person.emit('message:send', { channelId, serverId, content, ackId });
    await ack;
  };
  try {
    await joinChannelConfirmed(person, channelId, serverId, 'botrights');

    expect(await listed()).toEqual(['ping']);
    await say('/ban somebody');
    // The ordinary command sent after it arrives: the first one was held back and is not merely late.
    await say('/ping one');
    await expect.poll(() => heard).toEqual(['/ping one']);

    await api('PATCH', `/servers/${serverId}/roles/${roleId}`, { permissions: ORDINARY | USE_BOT_COMMANDS | BAN_MEMBERS }, owner, 'more rights');
    await expect.poll(listed, { timeout: 15_000 }).toEqual(['ping', 'ban']);
    await say('/ban somebody');
    await expect.poll(() => heard).toEqual(['/ping one', '/ban somebody']);
  } finally {
    closeSockets(listener, person);
    await apiRequest(request, 'DELETE', `${BASE}/api/servers/${serverId}`, undefined, owner).catch(() => undefined);
  }
});
