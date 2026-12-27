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
    // The repository's pool too, so that the suites after this one find connections free.
    const { db } = await import('../../db/postgres');
    try { await db._pool.end(); } catch { /* already closed */ }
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

  it('answers mark it answered, an answer from the person reopens it, and they go with the feedback', async () => {
    const { Feedback } = await import('../../db/repositories/FeedbackRepository');
    await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, 'x', 0) ON CONFLICT DO NOTHING`, [user]);
    const f = await Feedback.add({ userId: user, kind: 'problem', area: null, body: `${user} ticket`, diagnostics: null }, 3000);
    await Feedback.addReply({ feedbackId: f._id, fromSupport: true, authorId: null, body: 'which device?' }, 4000);
    expect(await Feedback.find(f._id)).toMatchObject({ answeredAt: 4000, seenAt: null });
    await Feedback.markSeen(f._id, 'someone-else', 4500);
    expect((await Feedback.find(f._id))?.seenAt).toBeNull();
    await Feedback.markSeen(f._id, user, 4600);
    expect(await Feedback.close(f._id, 4700)).toBe(true);
    await Feedback.addReply({ feedbackId: f._id, fromSupport: false, authorId: user, body: 'phone' }, 5000);
    expect(await Feedback.find(f._id)).toMatchObject({ closedAt: null, seenAt: 5000 });
    expect((await Feedback.replies(f._id)).map((r) => r.body)).toEqual(['which device?', 'phone']);
    expect((await Feedback.mine(user)).some((m) => m._id === f._id)).toBe(true);
    await c.query('DELETE FROM feedback WHERE _id = $1', [f._id]);
    const { rows } = await c.query('SELECT count(*)::int AS n FROM feedback_replies WHERE "feedbackId" = $1', [f._id]);
    expect(rows[0].n).toBe(0);
  });
});
