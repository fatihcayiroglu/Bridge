process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createMockDb, makeChannel, makeMessage, makeServer, makeUser } from './helpers/mockDb';
const db = createMockDb();
jest.mock('../db/loader', () => db);
jest.mock('../db/index', () => db);
jest.mock('../middleware/rateLimit', () => ({ limits: {
  messages: () => (_q: unknown, _s: unknown, next: () => void) => next(),
  roles: () => (_q: unknown, _s: unknown, next: () => void) => next(),
} }));
jest.mock('../lib/messageContentPolicy', () => ({ checkMessageContent: jest.fn(async () => null) }));
import * as policy from '../lib/messageContentPolicy';
import * as availability from '../lib/channelWriteExpiryGuard';
import { Threads, Members } from '../db/repositories';
import router from '../routes/threads';
const user = makeUser(), server = makeServer(user._id), channel = makeChannel(server._id, { type: 'forum' });
const parent = makeMessage(channel._id, server._id, user._id);
const thread = { _id: 'async-thread', channelId: channel._id, serverId: server._id, parentMessageId: parent._id,
  createdBy: user._id, name: 'Thread', createdAt: 1, lastMessageAt: 1, messageCount: 0 };
const token = jwt.sign({ id: user._id, username: user.username, v: 0 }, process.env.JWT_SECRET, { expiresIn: '1h' });
let app: express.Express, emit: jest.Mock;
const expire = () => db.channels.update({ _id: channel._id }, { $set: { expiresAt: 1, expiryVersion: 1 } });
beforeEach(async () => {
  jest.restoreAllMocks(); db._reset(); db._pool = undefined;
  jest.mocked(policy.checkMessageContent).mockReset().mockResolvedValue(null);
  await db.users.insert(user); await db.servers.insert(server); await db.channels.insert(channel);
  await db.members.insert({ userId: user._id, serverId: server._id, joinedAt: 1 });
  await db.messages.insert(parent); await db.threads.insert(thread);
  emit = jest.fn(); app = express(); app.use(express.json()); app.set('io', { to: () => ({ emit }) });
  app.use('/api/threads', router);
  app.use((_error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: 'Fixture write failed' }));
});
const send = (path: string, body: Record<string, unknown>) => request(app).post(path).set('Authorization', `Bearer ${token}`).send(body);
const read = (surface: string) => request(app).get(surface === 'topic' ? `/api/threads/${thread._id}`
  : surface === 'history' ? `/api/threads/${thread._id}/messages` : `/api/threads/channel/${channel._id}`).set('Authorization', `Bearer ${token}`);

it.each(['topic', 'history', 'list'])('fails closed when the initial %s authority cannot be consulted', async surface => {
  jest.spyOn(availability, 'preflightChannelRead').mockResolvedValueOnce('unverifiable');
  const response = await read(surface);
  expect(response.status).toBe(503); expect(response.body).toEqual({ error: 'Channel availability could not be verified' });
});
it.each(['topic', 'history', 'list'])('fails closed when the final %s authority cannot be consulted', async surface => {
  jest.spyOn(availability, 'preflightChannelRead').mockResolvedValueOnce('live').mockResolvedValueOnce('unverifiable');
  const response = await read(surface);
  expect(response.status).toBe(503); expect(response.body).toEqual({ error: 'Channel availability could not be verified' });
});

it.each(['topic', 'history', 'list'])('refuses expired %s content even for the server owner', async surface => {
  await db.threadMessages.insert({ _id: 'read-secret', threadId: thread._id, channelId: channel._id, serverId: server._id,
    userId: user._id, content: 'Expired private reply', createdAt: 1 });
  await expire(); const response = await read(surface);
  expect(response.status).toBe(404);
  expect(response.body).toEqual({ error: surface === 'list' ? 'Channel not found' : 'Thread not found' });
});
it.each(['topic', 'history'])('refuses orphaned %s rows whose canonical channel disappeared', async surface => {
  await db.channels.remove({ _id: channel._id }); const response = await read(surface);
  expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Thread not found' });
});
it.each(['topic', 'history', 'list'])('rechecks %s availability after asynchronous membership reads', async surface => {
  const original = Members.findOne.bind(Members);
  jest.spyOn(Members, 'findOne').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(); return result; });
  const response = await read(surface); expect(response.status).toBe(404);
});
it('does not expose history that expires during the actual message lookup', async () => {
  const original = Threads.findMessages.bind(Threads);
  jest.spyOn(Threads, 'findMessages').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(); return result; });
  const response = await read('history'); expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Thread not found' });
});
it('does not expose a topic list that expires during its actual lookup', async () => {
  const original = Threads.findByChannel.bind(Threads);
  jest.spyOn(Threads, 'findByChannel').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(); return result; });
  const response = await read('list'); expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Channel not found' });
});

it.each(['forum', 'reply'])('refuses %s writes if expiry occurs during content enforcement', async kind => {
  jest.mocked(policy.checkMessageContent).mockImplementationOnce(async () => { await expire(); return null; });
  const response = kind === 'forum'
    ? await send('/api/threads', { channelId: channel._id, name: 'New forum post', firstMessage: 'First message' })
    : await send(`/api/threads/${thread._id}/messages`, { content: 'Late reply', clientNonce: 'async-reply-nonce' });
  expect(response.status).toBe(404); expect(await db.threads.find({ channelId: channel._id })).toHaveLength(1);
  expect(await db.threadMessages.find({ channelId: channel._id })).toEqual([]); expect(emit).not.toHaveBeenCalled();
});

it('refuses a stored nonce response when the channel expires during its lookup', async () => {
  await db.threadMessages.insert({ _id: 'stored-reply', threadId: thread._id, userId: user._id,
    channelId: channel._id, serverId: server._id, clientNonce: 'stored-reply-nonce', content: 'Private stored reply', createdAt: 1 });
  const original = Threads.findMessageByClientNonce.bind(Threads);
  jest.spyOn(Threads, 'findMessageByClientNonce').mockImplementationOnce(async (...args) => {
    const result = await original(...args); await expire(); return result;
  });
  const response = await send(`/api/threads/${thread._id}/messages`, { content: 'Private stored reply', clientNonce: 'stored-reply-nonce' });
  expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Thread not found' }); expect(emit).not.toHaveBeenCalled();
});

it('suppresses committed reply content after expiry during counter updates', async () => {
  const original = Threads.recordReply.bind(Threads);
  jest.spyOn(Threads, 'recordReply').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(); return result; });
  const response = await send(`/api/threads/${thread._id}/messages`, { content: 'Committed reply', clientNonce: 'committed-reply-nonce' });
  expect(response.status).toBe(404); expect(await db.threadMessages.find({ channelId: channel._id })).toHaveLength(1);
  expect(emit).not.toHaveBeenCalled();
});

it('rolls back a reply whose counter update fails, then safely retries the same nonce', async () => {
  jest.spyOn(Threads, 'recordReply').mockRejectedValueOnce(new Error('counter update failed'));
  const body = { content: 'Atomic reply', clientNonce: 'atomic-counter-nonce' };
  const failed = await send(`/api/threads/${thread._id}/messages`, body);
  expect(failed.status).toBe(500);
  expect(await db.threadMessages.find({ threadId: thread._id })).toEqual([]);
  expect((await db.threads.findOne({ _id: thread._id }))?.messageCount).toBe(0);
  expect(emit).not.toHaveBeenCalled();
  const retried = await send(`/api/threads/${thread._id}/messages`, body);
  expect(retried.status).toBe(200);
  expect(await db.threadMessages.find({ threadId: thread._id })).toHaveLength(1);
  expect((await db.threads.findOne({ _id: thread._id }))?.messageCount).toBe(1);
  expect((await db.messages.findOne({ _id: parent._id }))?.threadCount).toBe(1);
  expect(emit).toHaveBeenCalledTimes(1);
});

it('rolls back the reply and topic counter when the parent counter update fails', async () => {
  jest.spyOn(db.messages, 'update').mockRejectedValueOnce(new Error('parent counter failed'));
  const response = await send(`/api/threads/${thread._id}/messages`, { content: 'Atomic reply', clientNonce: 'atomic-parent-nonce' });
  expect(response.status).toBe(500);
  expect(await db.threadMessages.find({ threadId: thread._id })).toEqual([]);
  expect((await db.threads.findOne({ _id: thread._id }))?.messageCount).toBe(0);
  expect((await db.messages.findOne({ _id: parent._id }))?.threadCount ?? 0).toBe(0);
  expect(emit).not.toHaveBeenCalled();
});

it('refuses a nonce row with mismatched canonical tenant/channel scope', async () => {
  await db.threadMessages.insert({ _id: 'wrong-scope-reply', threadId: thread._id, userId: user._id,
    channelId: 'other-channel', serverId: 'other-server', clientNonce: 'wrong-scope-nonce', content: 'Must not be exposed', createdAt: 1 });
  const response = await send(`/api/threads/${thread._id}/messages`, { content: 'Retry', clientNonce: 'wrong-scope-nonce' });
  expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Thread not found' });
  expect(emit).not.toHaveBeenCalled();
});

it('refuses a thread locked while asynchronous content enforcement is running', async () => {
  jest.mocked(policy.checkMessageContent).mockImplementationOnce(async () => {
    await db.threads.update({ _id: thread._id }, { $set: { locked: true } }); return null;
  });
  const response = await send(`/api/threads/${thread._id}/messages`, { content: 'Late reply', clientNonce: 'locked-thread-nonce' });
  expect(response.status).toBe(423); expect(response.body).toEqual({ error: 'Thread is locked' });
  expect(await db.threadMessages.find({ threadId: thread._id })).toEqual([]); expect(emit).not.toHaveBeenCalled();
});

it('rolls back forum metadata when its first message cannot be stored', async () => {
  jest.spyOn(Threads, 'insertMessage').mockRejectedValueOnce(new Error('First message storage failed'));
  const response = await send('/api/threads', { channelId: channel._id, name: 'Atomic forum post', firstMessage: 'Required first message' });
  expect(response.status).toBe(500);
  expect(await db.threads.find({ channelId: channel._id })).toHaveLength(1);
  expect(await db.threadMessages.find({ channelId: channel._id })).toEqual([]);
  expect(emit).not.toHaveBeenCalled();
});

it('removes uncommitted forum metadata if the channel expires before its first message', async () => {
  const original = Threads.insert.bind(Threads);
  jest.spyOn(Threads, 'insert').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(); return result; });
  const response = await send('/api/threads', { channelId: channel._id, name: 'Atomic forum post', firstMessage: 'Required first message' });
  expect(response.status).toBe(404);
  expect(await db.threads.find({ channelId: channel._id })).toHaveLength(1);
  expect(await db.threadMessages.find({ channelId: channel._id })).toEqual([]);
  expect(emit).not.toHaveBeenCalled();
});

// P7: permission alone must not allow mutations on unavailable channels.
// A final check suppresses stale publications after asynchronous storage,
// but this does not turn metadata UPDATE/DELETE into an atomic transaction.
type ThreadManagementCase = 'pin' | 'lock' | 'rename' | 'delete';
const managementCases: ThreadManagementCase[] = ['pin', 'lock', 'rename', 'delete'];
function manageThread(kind: ThreadManagementCase) {
  const path = `/api/threads/${thread._id}`;
  switch (kind) {
    case 'pin': return request(app).patch(`${path}/pin`).set('Authorization', `Bearer ${token}`).send({ pinned: true });
    case 'lock': return request(app).patch(`${path}/lock`).set('Authorization', `Bearer ${token}`).send({ locked: true });
    case 'rename': return request(app).patch(path).set('Authorization', `Bearer ${token}`).send({ name: 'Updated secret title' });
    case 'delete': return request(app).delete(path).set('Authorization', `Bearer ${token}`);
  }
}

it.each(managementCases)('refuses expired channel management %s before any mutation', async kind => {
  await expire();
  const response = await manageThread(kind);
  expect(response.status).toBe(404);
  expect(response.body).toEqual({ error: 'Thread not found' });
  const retained = await db.threads.findOne({ _id: thread._id });
  expect(retained).toMatchObject({ name: thread.name, messageCount: 0 });
  expect(retained?.pinned ?? false).toBe(false);
  expect(retained?.locked ?? false).toBe(false);
  expect(emit).not.toHaveBeenCalled();
});

it.each(managementCases)('fails closed if channel availability is unavailable for %s', async kind => {
  const proof = jest.spyOn(availability, 'preflightChannelWrite').mockResolvedValueOnce('unverifiable');
  const response = await manageThread(kind);
  expect(proof).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(503);
  expect(response.body).toEqual({ error: 'Channel availability could not be verified' });
  expect(await db.threads.findOne({ _id: thread._id })).toMatchObject({ name: thread.name });
  expect(emit).not.toHaveBeenCalled();
});

it.each(managementCases)('does not acknowledge or broadcast %s if authority fails after storage', async kind => {
  const proof = jest.spyOn(availability, 'preflightChannelWrite')
    .mockResolvedValueOnce('live').mockResolvedValueOnce('denied');
  const response = await manageThread(kind);
  expect(proof).toHaveBeenCalledTimes(2);
  expect(response.status).toBe(404);
  expect(response.body).toEqual({ error: 'Thread not found' });
  expect(emit).not.toHaveBeenCalled();
  // A post-write denial cannot retroactively roll back committed metadata.
  if (kind === 'delete') expect(await db.threads.findOne({ _id: thread._id })).toBeFalsy();
  else expect(await db.threads.findOne({ _id: thread._id })).toBeTruthy();
});
