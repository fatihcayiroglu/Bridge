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
import { Threads } from '../db/repositories';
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
