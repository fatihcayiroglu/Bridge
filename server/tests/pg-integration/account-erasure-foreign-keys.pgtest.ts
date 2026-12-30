// Anonymizing a column that points at users through a foreign key (feedback, tournaments, workflows, Labs switches,
// incidents) once wrote the tombstone id there, which no user row has: the whole erasure failed, and a person who had
// sent feedback could not delete their account. Such a column now becomes NULL; every one of them must allow it.
import type { TransactionRunner } from '../../lib/accountDeletion';

const db = require('../../db/loader').default;
const { eraseAccountData, userForeignKeyColumns } = require('../../lib/accountDeletion');
const { LIFECYCLE } = require('../../lib/accountLifecycle');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const WHO = 'pgt-fk-erasure-user';

RUN('erasing an account with rows that point at it', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  beforeAll(async () => {
    await db._initSchema();
    await q('DELETE FROM feedback WHERE _id = $1', ['pgt-fk-feedback']);
    await q('DELETE FROM users WHERE _id = $1', [WHO]);
  });
  afterAll(async () => { await q('DELETE FROM feedback WHERE _id = $1', ['pgt-fk-feedback']); await db._pool.end(); });

  test('every anonymized column that points at users may become NULL', async () => {
    const pointing = await userForeignKeyColumns(db._pool);
    const anonymized = (LIFECYCLE as Array<{ table: string; columns: string[]; disposition: string }>)
      .filter((r) => r.disposition === 'ANONYMIZE').flatMap((r) => r.columns.map((c) => `${r.table}.${c}`))
      .filter((key) => pointing.has(key));
    expect(anonymized.length).toBeGreaterThan(0);
    for (const key of anonymized) {
      const [table, column] = key.split('.') as [string, string];
      const [row] = await q('SELECT is_nullable FROM information_schema.columns WHERE table_schema = \'public\' AND table_name = $1 AND column_name = $2', [table, column]);
      expect([key, row?.is_nullable]).toEqual([key, 'YES']);
    }
  });

  test('a person who sent feedback can delete their account; the feedback stays without them', async () => {
    await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [WHO]);
    await q('INSERT INTO feedback (_id, "userId", kind, body, "createdAt") VALUES ($1, $2, \'idea\', \'hi\', 1)', ['pgt-fk-feedback', WHO]);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, WHO);
    expect(await q('SELECT "userId" FROM feedback WHERE _id = $1', ['pgt-fk-feedback'])).toEqual([{ userId: null }]);
    expect(await q('SELECT 1 FROM users WHERE _id = $1', [WHO])).toEqual([]);
  });
});
