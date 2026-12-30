// Parental controls on PostgreSQL (migration 124; lib/guardians.ts): two asks at once cannot pass the limit,
// accepting brings the teen under the locks, and the age is raised to guardian_confirmed, never to verified.
import { Client } from 'pg';

const PG_URL = process.env.PG_TEST_URL;
const d = PG_URL ? describe : describe.skip;

d('guardian links', () => {
  const tag = Math.random().toString(36).slice(2, 10);
  const teen = `teen_${tag}`;
  const grown = [1, 2, 3, 4].map((n) => `adult${n}_${tag}`);
  let c: Client;

  beforeAll(async () => {
    c = new Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(
      `INSERT INTO users (_id, username, "displayName", password, "createdAt", "adultOn", "ageAssurance", "dmPrivacy", "friendSuggestions")
       VALUES ($1, $1, $1, 'x', 0, '2099-01-01', 'self_declared', 'everyone', TRUE)`, [teen]);
    for (const id of grown) {
      await c.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt", "ageAssurance") VALUES ($1, $1, $1, 'x', 0, 'self_declared')`, [id]);
    }
  });
  afterAll(async () => {
    await c.query('DELETE FROM users WHERE _id = ANY($1)', [[teen, ...grown]]);
    await c.end();
  });

  it('a teen has at most two guardians, even when four are asked at once, and nobody is asked twice', async () => {
    const { Guardians } = await import('../../db/repositories/GuardianRepository');
    const asked = await Promise.all(grown.map((g) => Guardians.invite(teen, g)));
    expect(asked.filter(Boolean)).toHaveLength(2);
    const first = asked.find(Boolean)!;
    expect(await Guardians.invite(teen, first.guardianId)).toBeNull();
  });

  it('accepting brings the teen under the locks and confirms the age as a guardian would, not as verified', async () => {
    const { Guardians } = await import('../../db/repositories/GuardianRepository');
    const [link] = (await Guardians.linksOf(teen)).filter((l) => l.linkState === 'invited');
    expect(await Guardians.accept(link._id, 'not-the-guardian')).toBeNull();
    const accepted = await Guardians.accept(link._id, link.guardianId);
    expect(accepted?.linkState).toBe('active');
    const { rows } = await c.query(`SELECT "dmPrivacy", "friendSuggestions", "ageAssurance" FROM users WHERE _id = $1`, [teen]);
    expect(rows[0]).toEqual({ dmPrivacy: 'friends', friendSuggestions: false, ageAssurance: 'guardian_confirmed' });
    expect(await Guardians.locksFor(teen)).toEqual({ dmFriends: true, suggestionsOff: true });
  });

  it('a teen who ends the link leaves it visible to the guardian, and the locks stop', async () => {
    const { Guardians } = await import('../../db/repositories/GuardianRepository');
    const [active] = (await Guardians.linksOf(teen)).filter((l) => l.linkState === 'active');
    expect(await Guardians.endByTeen(active._id, teen)).toBe('ended');
    expect((await Guardians.find(active._id))?.linkState).toBe('ended');
    expect(await Guardians.locksFor(teen)).toEqual({ dmFriends: false, suggestionsOff: false });
    expect(await Guardians.removeByGuardian(active._id, active.guardianId)).toBe(true);
    expect(await Guardians.find(active._id)).toBeNull();
  });

  it('the database refuses a link of a person with themselves', async () => {
    await expect(c.query(
      `INSERT INTO guardian_links (_id, "teenId", "guardianId", "linkState", "createdAt") VALUES ($1, $2, $2, 'invited', 0)`,
      [`self_${tag}`, teen])).rejects.toThrow();
  });
});
