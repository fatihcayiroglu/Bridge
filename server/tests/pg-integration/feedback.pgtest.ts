// Feedback on PostgreSQL (migration 125): kept, listed newest first, closed once, and the account let go of
// when it is deleted.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('feedback', () => {
  const user = `fb_${Math.random().toString(36).slice(2, 10)}`;
  let c: Client;
  beforeAll(async () => {
    c = new Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0)`, [user]);
  });
  afterAll(async () => {
    await c.query(`DELETE FROM feedback WHERE body LIKE $1`, [`${user}%`]);
    await c.query('DELETE FROM users WHERE _id = $1', [user]);
    await c.end();
  });

  it('keeps, lists, closes once, and forgets the account that is deleted', async () => {
    const { Feedback } = await import('../../db/repositories/FeedbackRepository');
    const older = await Feedback.add({ userId: user, kind: 'idea', area: 'settings', body: `${user} older`, diagnostics: { platform: 'web' } }, 1000);
    const newer = await Feedback.add({ userId: null, kind: 'problem', area: null, body: `${user} newer`, diagnostics: null }, 2000);
    const mine = (await Feedback.list({ includeClosed: true, limit: 100 })).filter((f) => f.body.startsWith(user));
    expect(mine.map((f) => f._id)).toEqual([newer._id, older._id]);
    expect(mine[1].diagnostics).toEqual({ platform: 'web' });
    expect(await Feedback.close(newer._id)).toBe(true);
    expect(await Feedback.close(newer._id)).toBe(false);
    expect((await Feedback.list({ limit: 100 })).some((f) => f._id === newer._id)).toBe(false);
    await c.query('DELETE FROM users WHERE _id = $1', [user]);
    const { rows } = await c.query('SELECT "userId" FROM feedback WHERE _id = $1', [older._id]);
    expect(rows[0].userId).toBeNull();
    await expect(c.query(`INSERT INTO feedback (_id, kind, body, "createdAt") VALUES ('bad_${user}', 'rant', 'x', 0)`)).rejects.toThrow();
  });
});
