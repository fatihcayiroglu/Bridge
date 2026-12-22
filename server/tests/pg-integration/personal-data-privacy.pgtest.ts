// server/tests/pg-integration/personal-data-privacy.pgtest.ts
//
// Real PostgreSQL (P10, 2026-12-10): the privacy-filtered export of client error reports, federation records and
// received notifications; the personal_data_requests table (migration 106) and its constraints; and erasure of
// both. Every test runs inside a transaction that is always rolled back.
//
// Runs only with PG_TEST_URL.

import { readFilteredPersonalData } from '../../lib/personalDataFilters';
import { eraseAccountData, type Queryable, type TransactionRunner } from '../../lib/accountDeletion';
import { TOMBSTONE_USER_ID } from '../../lib/accountLifecycle';

const db = require('../../db/loader').default;

const PG_URL = process.env.PG_TEST_URL;
const RUN = PG_URL ? describe : describe.skip;
const P = 'pgt-pdp';
const ME = `${P}-me`;
const OTHER = `${P}-other`;
const ROLLED_BACK = Symbol('rolled back');

type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

async function inRolledBackTransaction(fn: (c: Client) => Promise<void>): Promise<void> {
  const client = await db._pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    throw ROLLED_BACK;
  } catch (err) {
    if (err !== ROLLED_BACK) throw err;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

const SECRETS = [
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtZSJ9.c2lnbmF0dXJl', '203.0.113.77', 'Mozilla/5.0 (Secret UA)', '/srv/bridge/app.js',
  'worker-7', 'ECONNREFUSED 10.0.0.5', 'other-private-content', 'https://remote.example/notes/1', '-----BEGIN',
  'token=abc', 'api_key',
];
// The public actor URL of a remote account that followed, liked, wrote to or sent an activity to the person is
// exported, by design, as `remoteActorUrl` (portability metadata: who interacted with them). It must appear nowhere
// else, and not at all for the notification, whose actor is withheld.
const REMOTE_ACTOR = 'https://remote.example/users/stranger';

async function seed(c: Client): Promise<void> {
  const insertError = `INSERT INTO client_error_events (_id, type, message, source, line, col, stack, url, user_agent, lang, user_id, ip, created_at)
    VALUES ($1, 'error', $2, 'app.js', 1, 2, $3, $4, 'Mozilla/5.0 (Secret UA)', 'tr', $5, '203.0.113.77', 10)`;
  await c.query(insertError, [`${P}-e1`, 'Failed: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtZSJ9.c2lnbmF0dXJl token=abc',
    'at /srv/bridge/app.js:1:2', 'https://bridge.example/channels/1?token=abc', ME]);
  await c.query(insertError, [`${P}-e2`, 'someone else', 'x', 'https://bridge.example/', OTHER]);

  await c.query(`INSERT INTO ap_activities (_id, "targetUserId", "actorUserId", "actorUrl", type, "activityId", "noteId", activity,
      "claimOwner", "lastError", "createdAt")
    VALUES ($1, NULL, $2, 'https://bridge.example/users/me', 'Create', 'https://bridge.example/act/1', 'https://bridge.example/notes/1',
      $3::jsonb, 'worker-7', 'ECONNREFUSED 10.0.0.5', 20)`,
  [`${P}-sent`, ME, JSON.stringify({ type: 'Create', object: { id: 'https://bridge.example/notes/1', type: 'Note', content: 'my own post',
    to: ['https://www.w3.org/ns/activitystreams#Public'], privateKey: '-----BEGIN PRIVATE KEY-----' }, signature: { signatureValue: 'api_key' } })]);
  await c.query(`INSERT INTO ap_activities (_id, "targetUserId", "actorUserId", "actorUrl", type, activity, "createdAt")
    VALUES ($1, $2, NULL, 'https://remote.example/users/stranger', 'Create', $3::jsonb, 21)`,
  [`${P}-recv`, ME, JSON.stringify({ object: { content: 'other-private-content' } })]);
  await c.query(`INSERT INTO ap_activities (_id, "targetUserId", "actorUserId", "actorUrl", type, activity, "createdAt")
    VALUES ($1, $2, NULL, 'https://remote.example/users/x', 'Create', '{}'::jsonb, 22)`, [`${P}-unrelated`, OTHER]);

  await c.query(`INSERT INTO ap_messages (_id, "actorUrl", content, "targetUserId", visibility, "createdAt")
    VALUES ($1, 'https://remote.example/users/stranger', 'other-private-content', $2, 'direct', 23)`, [`${P}-dm`, ME]);
  await c.query(`INSERT INTO ap_likes (_id, "actorUrl", "fromUserId", "objectUrl", "targetUserId", "createdAt")
    VALUES ($1, 'https://remote.example/users/stranger', NULL, 'https://bridge.example/notes/1', $2, 24)`, [`${P}-like`, ME]);
  await c.query(`INSERT INTO notifications (_id, "userId", type, "actorUrl", "noteUrl", "actorId", "createdAt")
    VALUES ($1, $2, 'mention', 'https://remote.example/users/stranger', 'https://remote.example/notes/1', $3, 25)`, [`${P}-n1`, ME, OTHER]);
}

async function columnsOf(c: Client, table: string): Promise<Set<string>> {
  const r = await c.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [table]);
  return new Set(r.rows.map((x: { column_name: string }) => x.column_name));
}
async function presentTables(c: Client): Promise<Set<string>> {
  const r = await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()`);
  return new Set(r.rows.map((x: { table_name: string }) => x.table_name));
}

RUN('real PostgreSQL: privacy-filtered personal data', () => {
  afterAll(async () => { try { await db._pool.end(); } catch { /* already closed */ } });

  test('the filtered export holds only the person\'s records and no secret, network or third-party detail', async () => {
    await inRolledBackTransaction(async (c) => {
      await seed(c);
      const out = await readFilteredPersonalData(c as unknown as Queryable, await presentTables(c), t => columnsOf(c, t), ME);
      expect((out.clientErrorReports as unknown[]).length).toBe(1);
      expect((out.federatedActivities as unknown[]).length).toBe(2);
      expect((out.federatedMessagesReceived as unknown[]).length).toBe(1);
      expect((out.federatedLikes as unknown[]).length).toBe(1);
      expect((out.notificationsReceived as unknown[]).length).toBe(1);
      const text = JSON.stringify(out);
      expect(text).toContain('my own post');
      expect(text).toContain('https://www.w3.org/ns/activitystreams#Public');
      for (const secret of SECRETS) expect({ secret, leaked: text.includes(secret) }).toEqual({ secret, leaked: false });
      const asRemoteActor = Object.values(out).flat()
        .filter((r) => (r as { remoteActorUrl?: unknown }).remoteActorUrl === REMOTE_ACTOR).length;
      expect(asRemoteActor).toBe(3);   // received activity, direct message, like
      expect(text.split(REMOTE_ACTOR).length - 1).toBe(asRemoteActor);
      expect(JSON.stringify(out.notificationsReceived)).not.toContain('remote.example');
      expect(text).not.toContain(OTHER);
      expect(text).not.toContain(`${P}-unrelated`);
      expect(text).not.toContain(`${P}-e2`);
    });
  });

  test('an injection-shaped user id stays a bound parameter and matches nothing', async () => {
    await inRolledBackTransaction(async (c) => {
      await seed(c);
      const out = await readFilteredPersonalData(c as unknown as Queryable, await presentTables(c), t => columnsOf(c, t), `' OR '1'='1`);
      for (const rows of Object.values(out)) expect(rows).toEqual([]);
    });
  });

  test('personal_data_requests refuses unknown, empty, NULL-element and inconsistent rows; one open request per person', async () => {
    await inRolledBackTransaction(async (c) => {
      const ins = (id: string, cats: unknown, extra = '', vals: unknown[] = []) =>
        c.query(`INSERT INTO personal_data_requests (_id, "userId", categories, "createdAt", "dueAt"${extra ? ', ' + extra : ''})
                 VALUES ($1, $2, $3::text[], 1, 2${vals.map((_, i) => `, $${i + 4}`).join('')})`, [id, ME, cats, ...vals]);
      const refused = async (fn: () => Promise<unknown>, code: string) => {
        await c.query('SAVEPOINT s');
        await expect(fn()).rejects.toMatchObject({ code });
        await c.query('ROLLBACK TO SAVEPOINT s');
      };
      await refused(() => ins('a', ['everything']), '23514');
      await refused(() => ins('b', []), '23514');
      await refused(() => ins('c', ['other', null]), '23514');
      await refused(() => ins('d', null), '23502');
      await refused(() => c.query(`INSERT INTO personal_data_requests (_id, "userId", categories, "createdAt", "dueAt") VALUES ('e', $1, ARRAY['other'], 5, 5)`, [ME]), '23514');
      // A received request cannot carry a resolution; a closed one needs resolution, time and operator.
      await refused(() => ins('f', ['other'], 'resolution', ['fulfilled']), '23514');
      await refused(() => ins('g', ['other'], 'status, resolution, "closedAt"', ['completed', 'fulfilled', 3]), '23514');
      await refused(() => ins('h', ['other'], 'status, resolution, "closedAt", "closedBy"', ['completed', 'manifestly_unfounded', 3, 'op']), '23514');
      await refused(() => ins('i', ['other'], 'status, resolution, "closedAt", "closedBy"', ['refused', null, 3, 'op']), '23514');
      await refused(() => ins('j', ['other'], 'status', ['pending']), '23514');

      await ins('ok1', ['other']);
      await refused(() => ins('ok2', ['client_error_metadata']), '23505');
      await c.query(`UPDATE personal_data_requests SET status = 'completed', resolution = 'no_data', "closedAt" = 3, "closedBy" = 'op' WHERE _id = 'ok1'`);
      await ins('ok3', ['client_error_metadata']);
      const n = await c.query(`SELECT count(*)::int AS n FROM personal_data_requests WHERE "userId" = $1`, [ME]);
      expect(n.rows[0].n).toBe(2);
    });
  });

  test('erasure clears client error network data, deletes own requests and unlinks closed-by', async () => {
    const runner: TransactionRunner = async <T>(fn: (client: Queryable) => Promise<T>): Promise<T> => {
      const client = await db._pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, 'pdp_me', 'Me', 'x', 1), ($2, 'pdp_other', 'O', 'x', 1)`, [ME, OTHER]);
        await seed(client);
        await client.query(`INSERT INTO personal_data_requests (_id, "userId", categories, "createdAt", "dueAt") VALUES ($1, $2, ARRAY['other'], 1, 2)`, [`${P}-r-me`, ME]);
        await client.query(`INSERT INTO personal_data_requests (_id, "userId", categories, status, resolution, "createdAt", "dueAt", "closedAt", "closedBy")
          VALUES ($1, $2, ARRAY['other'], 'completed', 'fulfilled', 1, 2, 3, $3)`, [`${P}-r-other`, OTHER, ME]);
        await fn(client);
        const err = (await client.query(`SELECT user_id, ip, user_agent, url, message FROM client_error_events WHERE _id = $1`, [`${P}-e1`])).rows[0];
        expect(err).toMatchObject({ user_id: TOMBSTONE_USER_ID, ip: null, user_agent: null, url: null });
        const other = (await client.query(`SELECT user_id, ip FROM client_error_events WHERE _id = $1`, [`${P}-e2`])).rows[0];
        expect(other).toEqual({ user_id: OTHER, ip: '203.0.113.77' });
        expect((await client.query(`SELECT _id FROM personal_data_requests WHERE _id = $1`, [`${P}-r-me`])).rows).toEqual([]);
        const closed = (await client.query(`SELECT "closedBy", status FROM personal_data_requests WHERE _id = $1`, [`${P}-r-other`])).rows[0];
        expect(closed).toEqual({ closedBy: TOMBSTONE_USER_ID, status: 'completed' });
        throw ROLLED_BACK;
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    await expect(eraseAccountData(db._pool, runner, ME, { purgeChannelMessages: false })).rejects.toBe(ROLLED_BACK);
  });
});
