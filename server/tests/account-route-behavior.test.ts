'use strict';
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const query = jest.fn();
const txQuery = jest.fn();
const db: any = {
  _pool: { query: (...args: unknown[]) => query(...args) },
  _transaction: jest.fn(async (fn: (c: any) => Promise<unknown>) => fn({ query: (...args: unknown[]) => txQuery(...args) })),
};
const users = { findById: jest.fn() };
const auth = { revokeAllForUser: jest.fn(async () => undefined) };
const compare = jest.fn();
const disconnect = jest.fn(async (..._args: unknown[]) => undefined);
const info = jest.fn(), warn = jest.fn(), error = jest.fn();

jest.mock('../db/loader', () => ({ __esModule: true, default: db }));
jest.mock('../db/repositories', () => ({ Users: users, Auth: auth }));
jest.mock('bcryptjs', () => ({ compare: (...args: unknown[]) => compare(...args) }));
jest.mock('../lib/sessionRevocation', () => ({ tellLiveSessions: jest.fn(async () => undefined), disconnectLiveUserSessions: (...args: unknown[]) => disconnect(...args) }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info, warn, error } }));
const invalidateTokenCache = jest.fn();
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: 'me' }; next(); },
  _invalidateTokenCache: (id: string) => invalidateTokenCache(id),
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_req: any, _res: any, next: () => void) => next(), api: () => (_req: any, _res: any, next: () => void) => next() } }));
const invalidateChannelMessages = jest.fn(async (_channelId: string) => undefined);
jest.mock('../lib/messageCache', () => ({ invalidateChannelMessages: (id: string) => invalidateChannelMessages(id) }));

import fs from 'fs';
import os from 'os';
import path from 'path';
const UPLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-account-route-'));
const savedUploadRoot = process.env.BRIDGE_UPLOAD_ROOT;
process.env.BRIDGE_UPLOAD_ROOT = UPLOAD_ROOT;
afterAll(() => {
  fs.rmSync(UPLOAD_ROOT, { recursive: true, force: true });
  if (savedUploadRoot === undefined) delete process.env.BRIDGE_UPLOAD_ROOT; else process.env.BRIDGE_UPLOAD_ROOT = savedUploadRoot;
});

import accountRouter, { exportOwnPoll, exportOwnPollVote } from '../routes/account';
import { stepUpHeader } from './helpers/stepUp';
import * as stepUp from '../lib/stepUp';

// P7 B2: export needs a `sensitive-export` grant, deletion a `destructive-admin` grant or (for a
// password account without 2FA) the existing inline password.
const EXPORT_PROOF = () => stepUpHeader('me', 'sensitive-export');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/account', accountRouter);
  return a;
}

const tableRows = (...names: string[]) => names.map(table_name => ({ table_name }));
const colRows = (...names: string[]) => names.map(column_name => ({ column_name }));

function installSqlModel(opts: {
  tables?: string[];
  columns?: Record<string, string[]>;
  serverOwners?: Array<{ _id: string; name: string; cnt: string }>;
  groupOwners?: Array<{ _id: string; cnt: string }>;
  exportRows?: Record<string, unknown[]>;
  referencedKeys?: string[];
  /** Columns with a foreign key to users ("table.column"): anonymizing writes NULL there (lib/accountDeletion.ts). */
  userForeignKeys?: string[];
} = {}) {
  const tables = opts.tables ?? [];
  const columns = opts.columns ?? {};
  query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('information_schema.tables')) return { rows: tableRows(...tables) };
    if (sql.includes('information_schema.columns')) return { rows: colRows(...(columns[String(params?.[0])] ?? [])) };
    if (sql.includes('FROM servers s WHERE')) return { rows: opts.serverOwners ?? [] };
    if (sql.includes('FROM group_dm_conversations g WHERE')) return { rows: opts.groupOwners ?? [] };
    if (sql.includes('SELECT * FROM friendships')) return { rows: opts.exportRows?.friendships ?? [] };
    if (sql.includes('SELECT * FROM blocks')) return { rows: opts.exportRows?.blocks ?? [] };
    if (sql.includes('FROM polls WHERE "createdBy"=$1')) return { rows: opts.exportRows?.pollsCreated ?? [] };
    if (sql.includes('FROM polls WHERE EXISTS')) return { rows: opts.exportRows?.pollsVoted ?? [] };
    if (sql.includes('FROM pg_constraint')) return { rows: (opts.userForeignKeys ?? []).map((tc) => ({ t: tc.split('.')[0], c: tc.split('.')[1] })) };
    if (sql.includes('WITH upload_refs')) return { rows: [{ referenced: (opts.referencedKeys ?? []).includes(String(params?.[0])) }] };
    const m = sql.match(/^SELECT [\s\S]*? FROM "([^"]+)"/);
    if (m) return { rows: opts.exportRows?.[m[1]] ?? [] };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  txQuery.mockImplementation(async (sql: string, params?: unknown[]) => (
    sql.includes('FOR UPDATE')
      ? { rows: [{ _id: params?.[0] }], rowCount: 1 }
      : { rows: [], rowCount: 1 }
  ));
}

describe('account export/delete production behavior', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db._pool = { query: (...args: unknown[]) => query(...args) };
    db._transaction.mockImplementation(async (fn: (c: any) => Promise<unknown>) => fn({ query: (...args: unknown[]) => txQuery(...args) }));
    users.findById.mockResolvedValue({ _id: 'me', username: 'alice', displayName: 'Alice', password: 'hash', email: 'a@example.test' });
    auth.revokeAllForUser.mockResolvedValue(undefined);
    compare.mockResolvedValue(true);
    disconnect.mockResolvedValue(undefined);
    installSqlModel();
  });

  it.each([
    ['GET', '/api/account/export'],
    ['GET', '/api/account/deletion-preflight'],
    ['DELETE', '/api/account'],
  ])('%s %s returns 503 when PostgreSQL pool is unavailable', async (method, path) => {
    db._pool = null;
    const r = method === 'DELETE'
      ? await request(app()).delete(path).send({ confirm: 'DELETE', password: 'pw' })
      : await request(app()).get(path).set(EXPORT_PROOF());
    expect(r.status).toBe(503);
  });

  it('export returns 404 when authenticated identity no longer exists', async () => {
    // The step-up guard reads the account first; it vanishes before the export reads it.
    users.findById.mockResolvedValueOnce({ _id: 'me', password: 'hash' }).mockResolvedValueOnce(null);
    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });

  it('exports only positive-listed profile fields and requester-scoped data', async () => {
    users.findById.mockResolvedValue({
      _id: 'me', username: 'alice', displayName: 'Alice', email: 'a@example.test',
      password: 'MUST-NOT-LEAK', twoFactorSecret: 'NOPE', dmPrivacy: 'friends',
    });
    installSqlModel({
      tables: ['messages', 'friendships', 'blocks', 'saved_messages'],
      columns: { messages: ['userId'], saved_messages: ['otherColumn'] },
      exportRows: {
        messages: [{ _id: 'm1', userId: 'me' }],
        friendships: [{ userId: 'me', friendId: 'f1' }],
        blocks: [{ blockerId: 'me', blockedId: 'b1' }],
      },
    });

    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('bridge-export-me.json');
    expect(res.body.profile).toEqual(expect.objectContaining({ _id: 'me', username: 'alice', dmPrivacy: 'friends' }));
    expect(res.body.profile.password).toBeUndefined();
    expect(res.body.profile.twoFactorSecret).toBeUndefined();
    expect(res.body.data.messages).toEqual([{ _id: 'm1', userId: 'me' }]);
    expect(res.body.data.savedMessages).toEqual([]); // table exists, scope column does not
    expect(res.body.data.uploads).toEqual([]);       // table absent
    expect(res.body.data.friendships).toHaveLength(1);
    expect(res.body.data.blocksCreated).toHaveLength(1);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('blocks WHERE "blockedId"'))).toBe(false);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.export.generated' }), expect.any(String));
  });

  it('X-P10-I: exports the suggestion opt-in, own event RSVPs/invitations and current activities; activity cache failure is noted, not fatal', async () => {
    const { setActivity, clearActivity, _resetActivityThrottle_TEST_ONLY } = await import('../lib/gameActivity');
    const { cache } = await import('../lib/redisAdapter');
    _resetActivityThrottle_TEST_ONLY();
    await setActivity('me', { gameId: 'manual', state: 'So What' }, 'friends', Date.now(), 'listening');
    users.findById.mockResolvedValue({ _id: 'me', username: 'alice', friendSuggestions: true });
    installSqlModel({
      tables: ['server_event_rsvp', 'server_event_invitations'],
      columns: { server_event_rsvp: ['user_id'], server_event_invitations: ['user_id'] },
      exportRows: {
        server_event_rsvp: [{ event_id: 'e1', user_id: 'me', status: 'going' }],
        server_event_invitations: [{ event_id: 'e2', user_id: 'me', status: 'pending' }],
      },
    });
    try {
      const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
      expect(res.status).toBe(200);
      expect(res.body.profile.friendSuggestions).toBe(true);
      expect(res.body.data.eventRsvps).toEqual([{ event_id: 'e1', user_id: 'me', status: 'going' }]);
      expect(res.body.data.eventInvitations).toEqual([{ event_id: 'e2', user_id: 'me', status: 'pending' }]);
      expect(res.body.data.activity.game).toBeNull();
      expect(res.body.data.activity.listening.presence.state).toBe('So What');
      expect(res.body.notes.activity).toBeUndefined();
      expect(query.mock.calls.filter(([sql]) => String(sql).includes('"server_event_rsvp"')).every(([sql, p]) => String(sql).includes('WHERE "user_id" = $1') && (p as unknown[])[0] === 'me')).toBe(true);

      const spy = jest.spyOn(cache, 'getAuthoritative').mockRejectedValue(new Error('redis down'));
      try {
        const degraded = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
        expect(degraded.status).toBe(200);
        expect(degraded.body.data.activity).toBeNull();
        expect(degraded.body.notes.activity).toMatch(/could not be read/);
      } finally { spy.mockRestore(); }
    } finally { await clearActivity('me', 'listening'); }
  });

  it('P10: exports own voice messages, group-DM memberships, podcast episodes and polls without other voters', async () => {
    installSqlModel({
      tables: ['voice_messages', 'group_dm_members', 'podcast_episodes', 'polls'],
      columns: { voice_messages: ['userId'], group_dm_members: ['userId'], podcast_episodes: ['createdBy'] },
      exportRows: {
        voice_messages: [{ _id: 'v1', userId: 'me', url: '/u/v1.ogg', duration: 3.2 }],
        group_dm_members: [{ _id: 'gm1', groupId: 'g1', userId: 'me', joinedAt: 1 }],
        podcast_episodes: [{ _id: 'pe1', createdBy: 'me', title: 'Episode 1' }],
        pollsCreated: [{ _id: 'p1', createdBy: 'me', question: 'Lunch?', options: [
          { id: '0', text: 'Pizza', votes: ['other-voter', 'me'] }, { id: '1', text: 'Soup', votes: ['second-voter'] }] }],
        pollsVoted: [{ _id: 'p2', createdBy: 'someone', serverId: 's1', channelId: 'c1', question: 'When?', options: [
          { id: '0', text: 'Now', votes: ['other-voter'] }, { id: '1', text: 'Later', votes: ['me', 'second-voter'] }] }],
      },
    });
    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(200);
    expect(res.body.data.voiceMessages).toEqual([{ _id: 'v1', userId: 'me', url: '/u/v1.ogg', duration: 3.2 }]);
    expect(res.body.data.groupDmMemberships).toEqual([{ _id: 'gm1', groupId: 'g1', userId: 'me', joinedAt: 1 }]);
    expect(res.body.data.podcastEpisodes).toEqual([{ _id: 'pe1', createdBy: 'me', title: 'Episode 1' }]);
    expect(res.body.data.pollsCreated).toEqual([{ _id: 'p1', createdBy: 'me', question: 'Lunch?', options: [
      { id: '0', text: 'Pizza', voteCount: 2 }, { id: '1', text: 'Soup', voteCount: 1 }] }]);
    expect(res.body.data.pollVotes).toEqual([{ pollId: 'p2', serverId: 's1', channelId: 'c1', question: 'When?', optionIds: ['1'] }]);
    const polls = JSON.stringify([res.body.data.pollsCreated, res.body.data.pollVotes]);
    expect(polls).not.toMatch(/other-voter|second-voter/);
    // Every new query is scoped to the caller.
    for (const marker of ['"voice_messages"', '"group_dm_members"', '"podcast_episodes"', 'FROM polls']) {
      const calls = query.mock.calls.filter(([sql]) => String(sql).includes(marker) && String(sql).startsWith('SELECT'));
      expect({ marker, calls: calls.length }).toEqual({ marker, calls: marker === 'FROM polls' ? 2 : 1 });
      expect(calls.every(([sql, params]) => String(sql).includes('$1') && (params as unknown[])[0] === 'me')).toBe(true);
    }
  });

  it('P10: exports the person\'s own rows that had no export decision, through fixed column lists where set', async () => {
    const own: Record<string, [string, string, string[]]> = {
      linkedAccounts: ['user_connections', 'userId', ['_id', 'userId', 'platform', 'handle', 'verified', 'createdAt', 'accessToken']],
      ownedGroupDms: ['group_dm_conversations', 'ownerId', ['_id', 'name', 'ownerId', 'iconUrl', 'createdAt']],
      threadsCreated: ['threads', 'createdBy', ['_id', 'createdBy']],
      eventsCreated: ['server_events', 'creator_id', ['id', 'creator_id']],
      federatedFollowRequests: ['ap_outgoing_follows', 'fromUserId', ['_id', 'fromUserId', 'targetActorUrl', 'activityId', 'accepted', 'acceptedAt', 'createdAt']],
      botRatings: ['bot_ratings', 'userId', ['_id', 'userId']],
      onboardingAnswers: ['onboarding_completions', 'userId', ['_id', 'userId']],
      unreadCounts: ['unread_counts', 'userId', ['_id', 'userId']],
      soundboardStats: ['soundboard_user_stats', 'userId', ['userId']],
      channelFollowsCreated: ['channel_follows', 'followedByUserId', ['_id', 'followedByUserId']],
      canvasStrokes: ['canvas_strokes', 'userId', ['id', 'userId']],
    };
    installSqlModel({
      tables: Object.values(own).map(([t]) => t),
      columns: Object.fromEntries(Object.values(own).map(([t, , cols]) => [t, cols])),
      exportRows: Object.fromEntries(Object.entries(own).map(([key, [t]]) => [t, [{ _id: `${key}-row` }]])),
    });
    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(200);
    for (const [key, [table, column]] of Object.entries(own)) {
      expect({ key, rows: res.body.data[key] }).toEqual({ key, rows: [{ _id: `${key}-row` }] });
      const calls = query.mock.calls.filter(([sql]) => String(sql).startsWith('SELECT') && String(sql).includes(`FROM "${table}"`));
      expect({ table, calls: calls.length }).toEqual({ table, calls: 1 });
      const [sql, params] = calls[0] as [string, unknown[]];
      expect(sql).toContain(`WHERE "${column}" = $1`);
      expect(params[0]).toBe('me');
    }
    // Fixed column lists: a column outside the list (here a token) is never selected; the bot token table is not read.
    const select = (t: string) => String(query.mock.calls.find(([sql]) => String(sql).includes(`FROM "${t}"`))?.[0]);
    expect(select('user_connections')).toBe('SELECT "_id", "platform", "handle", "verified", "createdAt" FROM "user_connections" WHERE "userId" = $1 LIMIT 50000');
    expect(select('user_connections')).not.toContain('accessToken');
    expect(select('ap_outgoing_follows')).not.toContain('activityId');
    expect(query.mock.calls.some(([sql]) => /FROM "?bots"?/.test(String(sql)))).toBe(false);
    // 2026-12-10: nothing is pending any more; withheld fields are named and can be asked for separately.
    expect(res.body.notes.pending).toBeUndefined();
    expect(res.body.notes.withheld).toContain('/api/account/data-requests');
  });

  it('P10: exports client error reports, federation records and received notifications privacy-filtered, even if the database returns more columns', async () => {
    const SECRET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtZSJ9.c2lnbmF0dXJlc2lnbmF0dXJl';
    installSqlModel({
      tables: ['client_error_events', 'ap_activities', 'ap_follows', 'ap_likes', 'ap_announces', 'ap_messages', 'notifications'],
      columns: {
        client_error_events: ['_id', 'type', 'message', 'source', 'line', 'col', 'stack', 'url', 'user_agent', 'lang', 'user_id', 'ip', 'created_at'],
        ap_activities: ['_id', 'targetUserId', 'actorUserId', 'actorUrl', 'type', 'activityId', 'noteId', 'activity', 'processed',
          'processedAt', 'claimOwner', 'claimUntil', 'attempts', 'lastError', 'publishedAt', 'createdAt'],
        ap_follows: ['_id', 'actorUrl', 'targetUserId', 'activityId', 'actorInbox', 'accepted', 'createdAt'],
        ap_likes: ['_id', 'actorUrl', 'fromUserId', 'activityId', 'objectUrl', 'targetUserId', 'createdAt'],
        ap_announces: ['_id', 'actorUrl', 'fromUserId', 'activityId', 'objectUrl', 'targetUserId', 'createdAt'],
        ap_messages: ['_id', 'actorUrl', 'channelId', 'content', 'apId', 'targetUserId', 'summary', 'attachments', 'visibility', 'published', 'createdAt'],
        notifications: ['_id', 'userId', 'type', 'actorUrl', 'activityId', 'noteId', 'noteUrl', 'dmId', 'serverId', 'channelId', 'messageId', 'actorId', 'read', 'createdAt'],
      },
      // Hostile rows: everything the tables hold, including what must never leave (a broken SELECT, a new column).
      exportRows: {
        client_error_events: [{ _id: 'ce1', type: 'error', message: `token=${SECRET} at https://bridge.example/app?sid=abc from 203.0.113.9`,
          source: 'script', line: 10, col: 2, stack: 'at /home/bridge/server/app.js:1', url: 'https://bridge.example/c/1?code=xyz',
          user_agent: 'Mozilla/5.0 Secret', lang: 'tr-TR', user_id: 'me', ip: '203.0.113.9', created_at: '1700000000000',
          has_ip: true, has_user_agent: true, has_url: true, has_stack: true }],
        ap_activities: [
          { _id: 'a1', actorUserId: 'me', type: 'Create', activityId: 'https://bridge.example/users/me/activities/1',
            noteId: 'https://bridge.example/users/me/notes/1', claimOwner: 'worker-7@10.0.0.5', lastError: 'ECONNREFUSED 10.0.0.9:5432',
            activity: { '@context': 'x', signature: { signatureValue: SECRET }, privateKeyPem: 'KEY', object: {
              id: 'https://bridge.example/users/me/notes/1', type: 'Note', content: 'my own post', to: ['https://www.w3.org/ns/activitystreams#Public'],
              cc: ['https://bridge.example/users/me/followers?token=abc'], secretField: 'x' } }, publishedAt: 5, createdAt: 5 },
          { _id: 'a2', targetUserId: 'me', actorUserId: 'other-local-user', actorUrl: 'https://remote.example/users/bob?key=1',
            type: 'Create', activityId: 'https://remote.example/a/9', activity: { object: { content: 'bob private text' } },
            claimOwner: 'w', lastError: 'boom', createdAt: 6 }],
        ap_follows: [{ _id: 'f1', actorUrl: 'https://remote.example/users/carol', targetUserId: 'me', activityId: 'https://remote.example/f/1',
          actorInbox: 'https://remote.example/inbox', accepted: true, createdAt: 7 }],
        ap_likes: [{ _id: 'l1', fromUserId: 'me', objectUrl: 'https://remote.example/n/1', activityId: null, actorUrl: 'https://bridge.example/users/me', createdAt: 8 }],
        ap_announces: [{ _id: 'b1', targetUserId: 'me', actorUrl: 'https://remote.example/users/dan', objectUrl: 'https://bridge.example/users/me/notes/1', createdAt: 9 }],
        ap_messages: [{ _id: 'm1', targetUserId: 'me', actorUrl: 'https://remote.example/users/eve', content: 'eve private dm', summary: 's',
          attachments: [{ url: 'https://remote.example/f.png' }], apId: 'https://remote.example/n/2', visibility: 'direct', published: 10, createdAt: 11 }],
        notifications: [{ _id: 'n1', userId: 'me', type: 'mention', actorId: 'someone-else', actorUrl: 'https://remote.example/users/eve',
          noteUrl: 'https://remote.example/n/3', serverId: 's1', channelId: 'c1', messageId: 'msg1', read: false, createdAt: 12,
          has_actorId: true, has_actorUrl: true, has_noteUrl: true }],
      },
    });
    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.clientErrorReports).toEqual([{ id: 'ce1', type: 'error', source: 'script', language: 'tr-TR', createdAt: 1700000000000,
      message: 'token=[redacted] at [url] from [ip]', withheld: ['ip', 'userAgent', 'pageUrl', 'stack'] }]);
    expect(d.federatedActivities).toEqual([
      { id: 'a1', direction: 'sent', type: 'Create', activityId: 'https://bridge.example/users/me/activities/1',
        noteId: 'https://bridge.example/users/me/notes/1', publishedAt: 5, note: { id: 'https://bridge.example/users/me/notes/1',
          type: 'Note', content: 'my own post', summary: null, sensitive: false, inReplyTo: null, published: null, updated: null,
          to: ['https://www.w3.org/ns/activitystreams#Public'], cc: ['https://bridge.example/users/me/followers'] } },
      { id: 'a2', direction: 'received', type: 'Create', activityId: 'https://remote.example/a/9', noteId: null,
        remoteActorUrl: 'https://remote.example/users/bob', receivedAt: 6, withheld: ['activityDocument'] }]);
    expect(d.federatedFollowers).toEqual([{ id: 'f1', remoteActorUrl: 'https://remote.example/users/carol',
      activityId: 'https://remote.example/f/1', accepted: true, followedAt: 7 }]);
    expect(d.federatedLikes).toEqual([{ id: 'l1', direction: 'sent', objectUrl: 'https://remote.example/n/1', activityId: null, createdAt: 8 }]);
    expect(d.federatedAnnounces).toEqual([{ id: 'b1', direction: 'received', objectUrl: 'https://bridge.example/users/me/notes/1',
      activityId: null, remoteActorUrl: 'https://remote.example/users/dan', createdAt: 9 }]);
    expect(d.federatedMessagesReceived).toEqual([{ id: 'm1', remoteActorUrl: 'https://remote.example/users/eve',
      noteId: 'https://remote.example/n/2', inReplyTo: null, visibility: 'direct', published: 10, receivedAt: 11, withheld: ['content'] }]);
    expect(d.notificationsReceived).toEqual([{ id: 'n1', type: 'mention', read: false, serverId: 's1', channelId: 'c1', dmId: null,
      messageId: 'msg1', createdAt: 12, withheld: ['actor', 'remoteNote'] }]);
    // Nothing secret, infrastructural or belonging to someone else reaches the file.
    const file = JSON.stringify(res.body);
    for (const leaked of [SECRET, '203.0.113.9', 'Mozilla', '/home/bridge', 'code=xyz', 'sid=abc', 'worker-7', '10.0.0', 'ECONNREFUSED',
      'signature', 'privateKeyPem', 'KEY"', 'secretField', 'bob private text', 'eve private dm', 'f.png', 'someone-else',
      'other-local-user', 'remote.example/inbox', 'remote.example/n/3', '?token', '?key']) {
      expect({ leaked, found: file.includes(leaked) }).toEqual({ leaked, found: false });
    }
    // Scope: every filtered query is bound to the caller; IP, user agent, URL, stack, claims and errors are never selected.
    const filteredSql = query.mock.calls.map(([sql, params]) => [String(sql), params as unknown[]] as const)
      .filter(([sql]) => /FROM "(client_error_events|ap_\w+|notifications)"/.test(sql));
    expect(filteredSql).toHaveLength(7);
    for (const [sql, params] of filteredSql) {
      expect(sql).toMatch(/ WHERE "\w+" = \$1( OR "\w+" = \$1)? LIMIT 50000$/);
      expect(params).toEqual(['me']);
      expect(sql).not.toMatch(/"(ip|user_agent|url|stack|line|col|lastError|claimOwner|claimUntil|attempts|processed|actorInbox|content|summary|attachments|actorId|noteUrl)"\s*(,|FROM)/);
    }
  });

  it('P10: a fixed column list with none of its columns on the schema exports nothing instead of SELECT * or failing', async () => {
    installSqlModel({ tables: ['user_connections'], columns: { user_connections: ['userId', 'accessToken'] } });
    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(200);
    expect(res.body.data.linkedAccounts).toEqual([]);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('FROM "user_connections"'))).toBe(false);
  });

  it('P10: a poll row without options or votes exports empty lists instead of failing', () => {
    expect(exportOwnPoll({ _id: 'p', options: null })).toEqual({ _id: 'p', options: [] });
    expect(exportOwnPoll({ _id: 'p', options: [null, { id: '0', text: 'x' }] })).toEqual({ _id: 'p', options: [{ id: '0', text: 'x', voteCount: 0 }] });
    expect(exportOwnPollVote({ _id: 'p' }, 'me')).toEqual({ pollId: 'p', serverId: null, channelId: null, question: null, optionIds: [] });
  });

  it('export fails visibly when PostgreSQL query fails', async () => {
    query.mockRejectedValueOnce(new Error('schema unavailable'));
    const res = await request(app()).get('/api/account/export').set(EXPORT_PROOF());
    expect(res.status).toBe(500);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.export.failed' }), expect.any(String));
  });

  it('P7 C1: portable identity export requires the existing sensitive-export step-up grant', async () => {
    const refused = await request(app()).get('/api/account/portable-export');
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'STEP_UP_REQUIRED', scope: 'sensitive-export', action: 'account.export' });
    expect(query).not.toHaveBeenCalled();

    const mismatch = await request(app()).get('/api/account/portable-export')
      .set(stepUpHeader('me', 'destructive-admin'));
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.reasons).toEqual(['step_up_scope_mismatch']);
    expect(query).not.toHaveBeenCalled();
  });

  it('P7 C1: portable snapshot exports only allowlisted identity fields and a reproducible digest', async () => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    users.findById.mockResolvedValue({
      _id: 'me', username: 'alice', displayName: 'Alice', bio: 'Hello', website: 'https://example.test',
      pronouns: 'she/her', avatarColor: '#123456', bannerColor: '#654321',
      password: 'SHOULD-NOT-LEAK', twoFactorSecret: 'SHOULD-NOT-LEAK',
      email: 'PRIVATE@example.test', location: 'PRIVATE GPS', refreshToken: 'SHOULD-NOT-LEAK',
      avatarUrl: 'https://source.example/private.png',
    });
    const res = await request(app()).get('/api/account/portable-export').set(EXPORT_PROOF());
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('bridge-portable-identity-v1.json');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).toMatchObject({
      format: 'bridge-portable-identity', version: 1,
      identity: { sourceUserId: 'me', username: 'alice', displayName: 'Alice', bio: 'Hello' },
      integrity: { algorithm: 'sha256', canonicalization: 'ordered-json-v1' },
      portability: { importSupported: false },
    });
    expect(Object.keys(res.body.identity).sort()).toEqual([
      'avatarColor', 'bannerColor', 'bio', 'displayName', 'pronouns',
      'sourceUserId', 'username', 'website',
    ].sort());
    const responseText = JSON.stringify(res.body);
    for (const forbidden of ['SHOULD-NOT-LEAK', 'PRIVATE@example.test', 'PRIVATE GPS', 'private.png']) {
      expect(responseText).not.toContain(forbidden);
    }
    const { format, version, exportedAt, identity } = res.body;
    expect(res.body.integrity.digest).toBe(
      createHash('sha256').update(JSON.stringify({ format, version, exportedAt, identity }), 'utf8').digest('hex'),
    );
    expect(query).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.portable_export.generated' }), expect.any(String));
  });

  it('P7 C1: cannot generate a portable snapshot for an account deleted after step-up', async () => {
    users.findById.mockResolvedValueOnce({ _id: 'me', password: 'hash' }).mockResolvedValueOnce(null);
    const res = await request(app()).get('/api/account/portable-export').set(EXPORT_PROOF());
    expect(res.status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });

  it('P7 C3: portable import preview requires a scoped proof and cannot mutate target state', async () => {
    const { buildPortableIdentityExport } = require('../lib/portableIdentity') as typeof import('../lib/portableIdentity');
    const source = buildPortableIdentityExport('foreign-instance-user', {
      username: 'origin', displayName: 'Origin', bio: 'Imported bio', website: 'https://example.test',
    }, '2026-10-11T12:00:00.000Z');
    const refused = await request(app()).post('/api/account/portable-import/preview').send(source);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'STEP_UP_REQUIRED', scope: 'sensitive-export', action: 'account.export' });
    const mismatched = await request(app()).post('/api/account/portable-import/preview')
      .set(stepUpHeader('me', 'account-security')).send(source);
    expect(mismatched.status).toBe(403);
    expect(query).not.toHaveBeenCalled();

    const res = await request(app()).post('/api/account/portable-import/preview')
      .set(EXPORT_PROOF()).send(source);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).toMatchObject({
      dryRun: true, applied: false, checksumVerified: true,
      mapping: { sourceUserId: 'foreign-instance-user', targetUserId: 'me', strategy: 'map-to-authenticated-account' },
    });
    expect(res.body.fields).toContainEqual({
      field: 'bio', current: '', proposed: 'Imported bio', changed: true,
    });
    expect(res.body.unsupportedFields.join(' ')).toContain('username');
    expect(query).not.toHaveBeenCalled();
    expect(txQuery).not.toHaveBeenCalled();
    expect(db._transaction).not.toHaveBeenCalled();
    expect(users.findById).toHaveBeenCalled();
  });

  it('P7 C3: damaged checksums, secret-bearing fields, unknown versions and oversized files fail closed', async () => {
    const { buildPortableIdentityExport } = require('../lib/portableIdentity') as typeof import('../lib/portableIdentity');
    const correct = buildPortableIdentityExport('origin', { username: 'alice', displayName: 'Alice' });
    const probes = [
      { ...correct, identity: { ...correct.identity, bio: 'tampered' } },
      { ...correct, identity: { ...correct.identity, password: 'secret' } },
      { ...correct, version: 999 },
      { ...correct, extra: 'unlisted field' },
      { ...correct, integrity: { ...correct.integrity, digest: '0'.repeat(64) } },
      { ...correct, portability: { ...correct.portability, importSupported: true } },
      { ...correct, identity: { ...correct.identity, bio: 'x'.repeat(17000) } },
    ];
    for (const bad of probes) {
      const response = await request(app()).post('/api/account/portable-import/preview')
        .set(EXPORT_PROOF()).send(bad);
      expect(response.status).toBe(422);
      expect(response.body.code).toBe('PORTABLE_IDENTITY_INVALID');
      expect(response.body.error).toBeTruthy();
    }
    expect(txQuery).not.toHaveBeenCalled();
    expect(db._transaction).not.toHaveBeenCalled();
  });

  it('P7 C3: checksum-valid legacy profile values never produce a falsely actionable preview', async () => {
    const { buildPortableIdentityExport, portableIdentityDigest } =
      require('../lib/portableIdentity') as typeof import('../lib/portableIdentity');
    const source = buildPortableIdentityExport('foreign-account', {
      username: 'foreign', displayName: 'Origin', bio: 'short bio',
      website: 'https://example.test', pronouns: 'they/them',
      avatarColor: '#2d9cdb', bannerColor: '#123456',
    }, '2026-10-11T12:00:00.000Z');

    // These are checksum-correct documents, not ordinary corruption. Every
    // value below would be silently transformed or rejected by /api/me.
    const incompatible = [
      { displayName: 'Ad\u200bmin' },
      { displayName: 'X'.repeat(33) },
      { displayName: '  Padded name  ' },
      { displayName: '' },
      { bio: 'x'.repeat(181) },
      { bio: 'Padded bio ' },
      { website: 'x'.repeat(121) },
      { website: ' https://example.test' },
      { pronouns: 'x'.repeat(41) },
      { pronouns: ' they/them ' },
      { avatarColor: 'url(https://attacker.invalid/track)' },
      { bannerColor: 'red' },
    ];
    for (const changed of incompatible) {
      const identity = { ...source.identity, ...changed };
      const invalid = {
        ...source,
        identity,
        integrity: { ...source.integrity, digest: portableIdentityDigest({ ...source, identity }) },
      };
      const res = await request(app()).post('/api/account/portable-import/preview')
        .set(EXPORT_PROOF()).send(invalid);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('PORTABLE_IDENTITY_INVALID');
      expect(res.body.error).toContain('cannot be applied losslessly');
    }

    // A valid checksum and a destination-compatible profile still preview.
    const accepted = await request(app()).post('/api/account/portable-import/preview')
      .set(EXPORT_PROOF()).send(source);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ dryRun: true, applied: false, checksumVerified: true });
    expect(accepted.body.fields).toContainEqual({
      field: 'bio', current: '', proposed: 'short bio', changed: true,
    });
    expect(query).not.toHaveBeenCalled();
    expect(txQuery).not.toHaveBeenCalled();
    expect(db._transaction).not.toHaveBeenCalled();
  });

  it('P7 C3 apply: confirmed profile writes only allowlisted columns under atomic stale-state guards', async () => {
    const { buildPortableIdentityExport } = require('../lib/portableIdentity') as typeof import('../lib/portableIdentity');
    const source = buildPortableIdentityExport('foreign-id', {
      username: 'source_login', displayName: 'Migrated Name', bio: 'New biography',
      website: 'https://profile.example', pronouns: 'they/them',
      avatarColor: '', bannerColor: '#123456',
      email: 'never.import@example.test', password: 'never-import',
    }, '2026-10-11T12:00:00.000Z');
    const expected = {
      displayName: 'Alice', bio: '', website: '', pronouns: '',
      avatarColor: '#2d9cdb', bannerColor: '#abcdef',
    };
    const body = { document: source, expected, targetUserId: 'me', confirm: 'APPLY_PORTABLE_PROFILE' };
    const noStepUp = await request(app()).post('/api/account/portable-import/apply').send(body);
    expect(noStepUp.status).toBe(403);
    expect(noStepUp.body).toMatchObject({ error: 'STEP_UP_REQUIRED', scope: 'account-security' });
    expect(query).not.toHaveBeenCalled();
    // A read-only export grant must NEVER authorize a profile mutation.
    const wrongScope = await request(app()).post('/api/account/portable-import/apply')
      .set(EXPORT_PROOF()).send(body);
    expect(wrongScope.status).toBe(403);
    expect(wrongScope.body).toMatchObject({ error: 'STEP_UP_REQUIRED', scope: 'account-security' });
    expect(query).not.toHaveBeenCalled();

    // SQL mocks must not throw Jest assertion errors *inside* the route's
    // catch block: that converts a useful SQL-contract failure into an opaque
    // HTTP 500. Assert exact statement and parameter contract after the call.
    query.mockResolvedValue({ rows: [{ _id: 'me' }], rowCount: 1 });
    const res = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send(body);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).toMatchObject({
      ok: true, applied: true, targetUserId: 'me', version: 1,
      appliedFields: ['displayName', 'bio', 'website', 'pronouns', 'bannerColor'],
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/^UPDATE users SET /);
    expect(sql).toContain('WHERE _id=$1 AND');
    expect(sql).toContain('COALESCE("displayName", \'\')=$8');
    expect(sql).toContain('COALESCE("bannerColor", \'\')=$13');
    expect(sql).not.toMatch(/username|password|email|token|sourceUserId|avatarUrl|membership/i);
    expect(params).toEqual([
      'me', 'Migrated Name', 'New biography', 'https://profile.example',
      'they/them', '#2d9cdb', '#123456',
      'Alice', '', '', '', '#2d9cdb', '#abcdef',
    ]);
    expect(txQuery).not.toHaveBeenCalled();
    expect(db._transaction).not.toHaveBeenCalled();
  });

  it('P7 C3 apply: confirmation and exact current-state snapshot are mandatory', async () => {
    const { buildPortableIdentityExport } = require('../lib/portableIdentity') as typeof import('../lib/portableIdentity');
    const source = buildPortableIdentityExport('origin', { username: 'origin', displayName: 'Origin' });
    const expected = {
      displayName: 'Alice', bio: '', website: '', pronouns: '', avatarColor: '', bannerColor: '',
    };
    for (const bad of [
      { document: source, expected },
      { document: source, expected, targetUserId: 'me', confirm: 'yes' },
      { document: source, expected, confirm: 'APPLY_PORTABLE_PROFILE', targetUserId: 'me', extra: 'reject-me' },
    ]) {
      const res = await request(app()).post('/api/account/portable-import/apply')
        .set(stepUpHeader('me', 'account-security')).send(bad);
      expect(res.status).toBe(400);
    }
    // A session can change accounts while a password/2FA step-up is open.
    // Even if the new account has IDENTICAL profile values, the prior preview
    // must not be applied to a different bearer-token subject.
    const switched = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send({
        document: source, expected, targetUserId: 'another-account',
        confirm: 'APPLY_PORTABLE_PROFILE',
      });
    expect(switched.status).toBe(409);
    expect(switched.body.code).toBe('PORTABLE_TARGET_ACCOUNT_CHANGED');
    expect(query).not.toHaveBeenCalled();
    const missingTarget = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send({
        document: source, expected, confirm: 'APPLY_PORTABLE_PROFILE',
      });
    expect(missingTarget.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
    const malformed = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send({
        document: source,
        expected: { ...expected, password: 'attack' },
        targetUserId: 'me',
        confirm: 'APPLY_PORTABLE_PROFILE',
      });
    expect(malformed.status).toBe(422);
    expect(malformed.body.code).toBe('PORTABLE_IDENTITY_INVALID');
    expect(query).not.toHaveBeenCalled();
  });

  it('P7 C3 apply: concurrent profile edits fail 409 without partial import; DB failures fail visibly', async () => {
    const { buildPortableIdentityExport } = require('../lib/portableIdentity') as typeof import('../lib/portableIdentity');
    const source = buildPortableIdentityExport('origin', { username: 'origin', displayName: 'Origin' });
    const body = {
      document: source, targetUserId: 'me', confirm: 'APPLY_PORTABLE_PROFILE',
      expected: { displayName: 'Alice', bio: '', website: '', pronouns: '', avatarColor: '', bannerColor: '' },
    };
    query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const conflict = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send(body);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('PORTABLE_PROFILE_CONFLICT');
    query.mockRejectedValueOnce(new Error('update failed; statement rolled back'));
    const unavailable = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send(body);
    expect(unavailable.status).toBe(500);
    db._pool = null;
    const noPg = await request(app()).post('/api/account/portable-import/apply')
      .set(stepUpHeader('me', 'account-security')).send(body);
    expect(noPg.status).toBe(503);
    expect(txQuery).not.toHaveBeenCalled();
    expect(db._transaction).not.toHaveBeenCalled();
  });

  it('preflight reports server and group-DM ownership blockers with member counts', async () => {
    installSqlModel({
      tables: ['servers','members','group_dm_conversations','group_dm_members'],
      serverOwners: [
        { _id: 'solo', name: 'Solo', cnt: '1' },
        { _id: 'community', name: 'Community', cnt: '4' },
        { _id: 'badcount', name: 'Bad', cnt: 'not-a-number' },
      ],
      groupOwners: [{ _id: 'g1', cnt: '2' }, { _id: 'gsolo', cnt: '1' }],
    });
    const res = await request(app()).get('/api/account/deletion-preflight');
    expect(res.status).toBe(200);
    expect(res.body.canDelete).toBe(false);
    expect(res.body.blockers).toEqual([
      { kind: 'server', id: 'community', name: 'Community', memberCount: 4 },
      { kind: 'group_dm', id: 'g1', memberCount: 2 },
    ]);
    expect(res.body.policy.length).toBeGreaterThan(20);
  });

  it('group-DM ownership lookup failure is isolated rather than crashing preflight', async () => {
    installSqlModel({ tables: ['group_dm_conversations','group_dm_members'] });
    query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('information_schema.tables')) return { rows: tableRows('group_dm_conversations','group_dm_members') };
      if (sql.includes('FROM group_dm_conversations')) throw new Error('legacy table drift');
      if (sql.includes('information_schema.columns')) return { rows: colRows(...[]) };
      throw new Error(`unexpected ${sql} ${params}`);
    });
    const res = await request(app()).get('/api/account/deletion-preflight');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ canDelete: true, blockers: [] }));
  });

  it('preflight returns 500 on non-isolated schema failure', async () => {
    query.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app()).get('/api/account/deletion-preflight');
    expect(res.status).toBe(500);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.preflight.failed' }), expect.any(String));
  });

  it('requires explicit destructive confirmation before reauthentication', async () => {
    const res = await request(app()).delete('/api/account').send({ password: 'pw' });
    expect(res.status).toBe(400);
    expect(users.findById).not.toHaveBeenCalled();
  });

  it('requires an existing user and a supplied password', async () => {
    users.findById.mockResolvedValueOnce(null);
    let res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'pw' });
    expect(res.status).toBe(404);

    users.findById.mockResolvedValueOnce({ _id: 'me', password: 'hash' });
    res = await request(app()).delete('/api/account').send({ confirm: 'DELETE' });
    expect(res.status).toBe(400);
    expect(compare).not.toHaveBeenCalled();
  });

  it('fails wrong-password deletion before any ownership/data mutation', async () => {
    compare.mockResolvedValueOnce(false);
    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'wrong' });
    // 400: yanlış parola oturumun geçersiz olduğu anlamına gelmez; 401 istemciyi çıkışa zorlardı.
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Password incorrect' });
    expect(db._transaction).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.delete.bad_password' }), expect.any(String));
  });

  it('blocks deletion rather than silently transferring a multi-member server', async () => {
    installSqlModel({ tables: ['servers','members'], serverOwners: [{ _id: 's1', name: 'Community', cnt: '2' }] });
    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(res.status).toBe(409);
    expect(res.body.blockers[0]).toEqual(expect.objectContaining({ kind: 'server', id: 's1' }));
    expect(db._transaction).not.toHaveBeenCalled();
  });

  it('applies DELETE, ANONYMIZE and sole-owner deletion atomically, then revokes live sessions', async () => {
    installSqlModel({
      tables: ['refresh_tokens','messages','audit_logs','servers','members'],
      columns: {
        refresh_tokens: ['userId'], messages: ['userId'], audit_logs: ['actorId','targetId'],
        servers: ['ownerId'], members: ['userId'],
      },
      serverOwners: [{ _id: 'solo', name: 'Solo', cnt: '1' }],
    });
    txQuery.mockImplementation(async (sql: string) => ({
      rows: sql.includes('FOR UPDATE') ? [{ _id: 'me' }] : [], rowCount: 1,
    }));
    auth.revokeAllForUser.mockRejectedValueOnce(new Error('already removed'));

    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ ok: true, deleted: true }));
    const sqls = txQuery.mock.calls.map(c => String(c[0]));
    expect(sqls.some(s => s.includes('DELETE FROM "refresh_tokens"'))).toBe(true);
    expect(sqls.some(s => s.includes('UPDATE "messages" SET "userId"'))).toBe(true);
    expect(sqls.some(s => s.includes('DELETE FROM "servers"'))).toBe(true);
    expect(sqls.some(s => s.includes('audit_logs'))).toBe(false); // RETAIN
    expect(sqls.at(-1)).toContain('DELETE FROM users');
    expect(disconnect).toHaveBeenCalledWith('me', 'account_deleted');
    // The deleted account's access token must not survive in the token-version cache.
    expect(invalidateTokenCache).toHaveBeenCalledWith('me');
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.deleted' }), expect.any(String));
  });

  it('scrubs author name/avatar snapshots in the identity UPDATE and releases profile files after commit', async () => {
    // Final21 Faz 19: silme yalnızca `userId`'yi değiştiriyordu; ad, avatar ve profil görselleri kalıyordu.
    installSqlModel({
      tables: ['messages', 'dm_messages', 'users', 'members'],
      columns: {
        messages: ['userId', 'channelId', 'replyTo', 'username', 'displayName', 'avatarColor', 'avatarUrl'],
        dm_messages: ['userId', 'displayName', 'avatarColor'],
        users: ['avatarUrl', 'bannerUrl'],
        members: ['userId', 'serverProfile'],
      },
      referencedKeys: ['uploads/avatars/avatar_shared.png'],
    });
    for (const [dir, name] of [['avatars', 'avatar_old.png'], ['avatars', 'avatar_now.png'], ['avatars', 'avatar_shared.png'], ['member-profiles', 'mp_av_1.webp']]) {
      fs.mkdirSync(path.join(UPLOAD_ROOT, dir), { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_ROOT, dir, name), 'x');
    }
    txQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('array_agg(DISTINCT "channelId")')) {
        return { rows: [{ channels: ['c1', 'c2'], avatars: ['/uploads/avatars/avatar_old.png', '/uploads/avatars/avatar_shared.png', 'https://cdn.example/x.png', '/uploads/avatars/../../secret'] }], rowCount: 1 };
      }
      if (sql.includes('FROM users WHERE _id')) return { rows: [{ avatarUrl: '/uploads/avatars/avatar_now.png', bannerUrl: null }], rowCount: 1 };
      if (sql.includes('FROM members WHERE "userId"')) return { rows: [{ serverProfile: { avatarUrl: '/uploads/member-profiles/mp_av_1.webp', bio: 'x' } }], rowCount: 1 };
      return { rows: [], rowCount: 3 };
    });

    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(res.status).toBe(200);
    const calls = txQuery.mock.calls.map(c => ({ sql: String(c[0]), params: c[1] as unknown[] }));
    const msgUpdate = calls.find(c => c.sql.startsWith('UPDATE "messages" SET "userId" = $2'));
    expect(msgUpdate?.sql).toBe('UPDATE "messages" SET "userId" = $2, "username" = $3, "displayName" = $4, "avatarColor" = $5, "avatarUrl" = $6 WHERE "userId" = $1');
    expect(msgUpdate?.params).toEqual(['me', 'deleted-user', '', '', '#2d9cdb', null]);
    const dmUpdate = calls.find(c => c.sql.startsWith('UPDATE "dm_messages"'));
    expect(dmUpdate?.sql).toBe('UPDATE "dm_messages" SET "userId" = $2, "displayName" = $3, "avatarColor" = $4 WHERE "userId" = $1');
    // Alıntı başlığı, kimlik bağı koparılmadan ÖNCE (satırlar hâlâ `userId` ile bulunurken) temizlenir.
    const replyIdx = calls.findIndex(c => c.sql.includes(`"replyTo" - 'displayName'`));
    expect(replyIdx).toBeGreaterThanOrEqual(0);
    expect(replyIdx).toBeLessThan(calls.indexOf(msgUpdate!));

    // Başvurusu kalmayan profil görselleri silinir; başvurulan KALIR; yabancı/kaçış yolları yok sayılır.
    expect(fs.existsSync(path.join(UPLOAD_ROOT, 'avatars', 'avatar_old.png'))).toBe(false);
    expect(fs.existsSync(path.join(UPLOAD_ROOT, 'avatars', 'avatar_now.png'))).toBe(false);
    expect(fs.existsSync(path.join(UPLOAD_ROOT, 'member-profiles', 'mp_av_1.webp'))).toBe(false);
    expect(fs.existsSync(path.join(UPLOAD_ROOT, 'avatars', 'avatar_shared.png'))).toBe(true);
    expect(res.body.profileAssets).toEqual({ removed: 3, alreadyAbsent: 0, stillReferenced: 1, failed: 0 });
    expect(invalidateChannelMessages.mock.calls.map(c => c[0]).sort()).toEqual(['c1', 'c2']);
  });

  it('skips lifecycle columns that do not exist in a partial historical schema', async () => {
    installSqlModel({ tables: ['messages'], columns: { messages: ['differentColumn'] } });
    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(res.status).toBe(200);
    expect(txQuery.mock.calls.map(c => String(c[0])).filter(s => s.includes('messages'))).toHaveLength(0);
  });

  it('returns 500 and does not disconnect sessions when transaction fails', async () => {
    installSqlModel({ tables: ['messages'], columns: { messages: ['userId'] } });
    db._transaction.mockRejectedValueOnce(new Error('transaction aborted'));
    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(res.status).toBe(500);
    expect(disconnect).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'account.delete.failed' }), expect.any(String));
  });
  it('P7 B2: export without a sensitive-export proof is refused before any data is read', async () => {
    const res = await request(app()).get('/api/account/export');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'STEP_UP_REQUIRED', action: 'account.export', scope: 'sensitive-export' });
    expect(query).not.toHaveBeenCalled();
    // A grant for another scope does not open the export.
    const wrong = await request(app()).get('/api/account/export').set(stepUpHeader('me', 'destructive-admin'));
    expect(wrong.status).toBe(403);
    expect(wrong.body.reasons).toEqual(['step_up_scope_mismatch']);
  });

  it('P7 B2: a destructive-admin grant deletes without the password — the SSO-only account path', async () => {
    users.findById.mockResolvedValue({ _id: 'me', username: 'alice', password: '' });
    const refused = await request(app()).delete('/api/account').send({ confirm: 'DELETE' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'STEP_UP_REQUIRED', scope: 'destructive-admin', methods: ['sign_in'] });
    const res = await request(app()).delete('/api/account')
      .set(stepUpHeader('me', 'destructive-admin', { method: 'sso' }))
      .send({ confirm: 'DELETE' });
    expect(res.status).toBe(200);
    expect(compare).not.toHaveBeenCalled();
  });

  it('P7 B2: an account with 2FA cannot be deleted with the password alone', async () => {
    users.findById.mockResolvedValue({ _id: 'me', username: 'alice', password: 'hash', twoFactorEnabled: true });
    const res = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'STEP_UP_REQUIRED', level: 2, methods: ['totp', 'backup_code', 'sign_in'] });
    // The supplied password is still verified (it was right), but it is not this account's full strength.
    expect(compare).toHaveBeenCalledWith('correct', 'hash');
    expect(db._transaction).not.toHaveBeenCalled();
    const l1 = await request(app()).delete('/api/account')
      .set(stepUpHeader('me', 'destructive-admin', { method: 'password' }))
      .send({ confirm: 'DELETE', password: 'correct' });
    expect(l1.status).toBe(403);
    expect(l1.body.reasons).toEqual(['step_up_level']);
    const l2 = await request(app()).delete('/api/account')
      .set(stepUpHeader('me', 'destructive-admin'))
      .send({ confirm: 'DELETE' });
    expect(l2.status).toBe(200);
  });

  it('P7 B2: deletion fails closed when the step-up check cannot run, and a vanished account is 401', async () => {
    jest.spyOn(stepUp, 'evaluateStepUp').mockRejectedValueOnce(new Error('counter offline'));
    const unavailable = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ error: 'STEP_UP_UNAVAILABLE', action: 'account.delete' });
    jest.spyOn(stepUp, 'evaluateStepUp').mockRejectedValueOnce('string failure');
    expect((await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' })).status).toBe(503);
    users.findById.mockResolvedValueOnce({ _id: 'me', password: 'hash' }).mockResolvedValueOnce(null);
    const gone = await request(app()).delete('/api/account').send({ confirm: 'DELETE', password: 'correct' });
    expect(gone.status).toBe(401);
    expect(db._transaction).not.toHaveBeenCalled();
  });
});

describe('P7 B2 — a supplied deletion password is always verified', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db._pool = { query: (...args: unknown[]) => query(...args) };
    users.findById.mockResolvedValue({ _id: 'me', username: 'alice', password: 'hash' });
    installSqlModel();
  });

  it('a wrong password is refused even beside a valid destructive-admin grant', async () => {
    compare.mockResolvedValueOnce(false);
    const res = await request(app()).delete('/api/account')
      .set(stepUpHeader('me', 'destructive-admin', { method: 'password' }))
      .send({ confirm: 'DELETE', password: 'wrong' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Password incorrect' });
    expect(db._transaction).not.toHaveBeenCalled();
  });

  it('the right password beside a grant deletes; a grant alone (no password sent) also deletes', async () => {
    compare.mockResolvedValueOnce(true);
    const withPassword = await request(app()).delete('/api/account')
      .set(stepUpHeader('me', 'destructive-admin', { method: 'password' }))
      .send({ confirm: 'DELETE', password: 'correct' });
    expect(withPassword.status).toBe(200);
    const grantOnly = await request(app()).delete('/api/account')
      .set(stepUpHeader('me', 'destructive-admin', { method: 'password' }))
      .send({ confirm: 'DELETE' });
    expect(grantOnly.status).toBe(200);
  });
});
