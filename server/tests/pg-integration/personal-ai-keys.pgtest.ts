// A person's own AI key on real PostgreSQL (migration 139): one row a person, replaced in place, never read back but
// through the one call that opens it, refused for an unknown provider, and gone with the account.
import type { TransactionRunner } from '../../lib/accountDeletion';

process.env.AP_ENCRYPTION_KEY = 'ab'.repeat(32);
const db = require('../../db/loader').default;
const { PersonalAiKeys } = require('../../db/repositories/PersonalAiKeyRepository');
const { sealPersonalKey, openPersonalKey } = require('../../lib/personalAiKey');
const { eraseAccountData } = require('../../lib/accountDeletion');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-aikey-';
const [ANNA, BEN] = ['anna', 'ben'].map((n) => P + n) as [string, string];
const KEY = 'sk-live-0123456789abcdef9876';

RUN('personal AI keys', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  beforeAll(async () => {
    await db._initSchema();
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
    for (const id of [ANNA, BEN]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
  });
  afterAll(async () => { await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]); await db._pool.end(); });

  test('one key a person, replaced in place, described without the key and opened only for that person', async () => {
    expect(await PersonalAiKeys.describe(ANNA)).toBeNull();
    await PersonalAiKeys.keep(ANNA, { provider: 'groq', model: 'llama', sealed: sealPersonalKey(KEY, ANNA, 'groq'), lastFour: '9876' }, 10);
    await PersonalAiKeys.keep(ANNA, { provider: 'openai', model: 'gpt-4o-mini', sealed: sealPersonalKey(KEY, ANNA, 'openai'), lastFour: '9876' }, 20);
    expect(await PersonalAiKeys.describe(ANNA)).toEqual({ provider: 'openai', model: 'gpt-4o-mini', lastFour: '9876', createdAt: 20 });
    const rows = await q('SELECT * FROM personal_ai_keys WHERE "userId" = $1', [ANNA]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(KEY);
    const kept = await PersonalAiKeys.sealedFor(ANNA);
    expect(openPersonalKey(kept.sealed, ANNA, kept.provider)).toBe(KEY);
    // Copied into somebody else's row, it opens nothing.
    await q('INSERT INTO personal_ai_keys ("userId", provider, model, sealed, "lastFour", "createdAt") VALUES ($1, $2, $3, $4, $5, 1)',
      [BEN, kept.provider, kept.model, kept.sealed, '9876']);
    const copied = await PersonalAiKeys.sealedFor(BEN);
    expect(openPersonalKey(copied.sealed, BEN, copied.provider)).toBeNull();
  });

  test('the table takes only the four providers and a last-four of four characters', async () => {
    await expect(q('INSERT INTO personal_ai_keys ("userId", provider, model, sealed, "lastFour", "createdAt") VALUES ($1, \'mine\', \'m\', \'v1:x\', \'abcd\', 1)', [`${P}nobody`])).rejects.toThrow();
    await expect(q('UPDATE personal_ai_keys SET provider = \'elsewhere\' WHERE "userId" = $1', [BEN])).rejects.toThrow();
    await expect(q('UPDATE personal_ai_keys SET "lastFour" = \'abc\' WHERE "userId" = $1', [BEN])).rejects.toThrow();
  });

  test('forgetting removes it, and erasing the account takes it with it', async () => {
    expect(await PersonalAiKeys.remove(BEN)).toBe(true);
    expect(await PersonalAiKeys.remove(BEN)).toBe(false);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, ANNA);
    expect(await q('SELECT 1 FROM personal_ai_keys WHERE "userId" = $1', [ANNA])).toEqual([]);
  });
});
