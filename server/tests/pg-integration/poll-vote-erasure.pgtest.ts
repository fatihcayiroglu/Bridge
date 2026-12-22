// server/tests/pg-integration/poll-vote-erasure.pgtest.ts
//
// Real PostgreSQL (P10, 2026-12-09): erasing an account anonymizes that person's poll votes, which live as
// user ids inside polls.options[].votes (JSONB), and the personal-data export finds exactly the polls the
// person voted in. Each test runs inside a transaction that is always rolled back.
//
// Runs only with PG_TEST_URL.

import { ANONYMIZE_POLL_VOTES_SQL } from '../../lib/accountDeletion';
import { TOMBSTONE_USER_ID } from '../../lib/accountLifecycle';

const db = require('../../db/loader').default;

const PG_URL = process.env.PG_TEST_URL;
const RUN = PG_URL ? describe : describe.skip;
const P = 'pgt-pollvote';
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

async function poll(c: Client, id: string, options: unknown): Promise<void> {
  await c.query(
    `INSERT INTO polls (_id, "channelId", "serverId", "createdBy", question, options, "createdAt")
     VALUES ($1, 'c', 's', 'creator', 'q', $2::jsonb, 1)`,
    [`${P}-${id}`, JSON.stringify(options)],
  );
}

const optionsOf = async (c: Client, id: string) =>
  (await c.query(`SELECT options FROM polls WHERE _id = $1`, [`${P}-${id}`])).rows[0].options;

RUN('real PostgreSQL: poll votes on account erasure', () => {
  afterAll(async () => { try { await db._pool.end(); } catch { /* already closed */ } });

  test('the erased person\'s votes become the tombstone; counts, order and other voters are unchanged', async () => {
    await inRolledBackTransaction(async (c) => {
      const voted = [
        { id: '0', text: 'A', votes: ['other-1', 'gone', 'other-2'] },
        { id: '1', text: 'B', votes: [] },
        { id: '2', text: 'C', votes: ['gone'], extra: { kept: true } },
      ];
      const untouched = [{ id: '0', text: 'A', votes: ['other-1'] }, { id: '1', text: 'B', votes: ['gone-not'] }];
      await poll(c, 'voted', voted);
      await poll(c, 'untouched', untouched);
      await poll(c, 'odd', [{ id: '0', text: 'no votes field' }, { id: '1', text: 'B', votes: 'someone' }]);

      const r = await c.query(ANONYMIZE_POLL_VOTES_SQL, ['gone', TOMBSTONE_USER_ID]);
      expect(r.rowCount).toBe(1);
      expect(await optionsOf(c, 'voted')).toEqual([
        { id: '0', text: 'A', votes: ['other-1', TOMBSTONE_USER_ID, 'other-2'] },
        { id: '1', text: 'B', votes: [] },
        { id: '2', text: 'C', votes: [TOMBSTONE_USER_ID], extra: { kept: true } },
      ]);
      expect(await optionsOf(c, 'untouched')).toEqual(untouched);
      expect(await optionsOf(c, 'odd')).toEqual([{ id: '0', text: 'no votes field' }, { id: '1', text: 'B', votes: 'someone' }]);
      // Nothing left that points at the person.
      const left = await c.query(
        `SELECT _id FROM polls WHERE _id LIKE $1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(options) o WHERE o->'votes' ? $2)`,
        [`${P}-%`, 'gone']);
      expect(left.rows).toEqual([]);
    });
  });

  test('the export query finds exactly the polls the person voted in', async () => {
    await inRolledBackTransaction(async (c) => {
      await poll(c, 'mine', [{ id: '0', text: 'A', votes: ['me', 'x'] }]);
      await poll(c, 'theirs', [{ id: '0', text: 'A', votes: ['x', 'mex'] }]);
      const rows = (await c.query(
        `SELECT _id FROM polls WHERE _id LIKE $2 AND EXISTS (SELECT 1 FROM jsonb_array_elements(options) o WHERE o->'votes' ? $1)`,
        ['me', `${P}-%`])).rows;
      expect(rows.map((r: { _id: string }) => r._id)).toEqual([`${P}-mine`]);
    });
  });
});
