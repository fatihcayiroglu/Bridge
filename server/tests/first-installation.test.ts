import type { MigrationQueryable } from '../db/postgres/versionedMigrations';
import { forgetFirstInstallation, installationCutOff, noteFirstInstallation } from '../db/postgres/firstInstallation';

const NOTE = 'bridge_first_installation';

/** Tables that are there, and which of them hold rows. The same on a real PostgreSQL: upgrade-source-preflight.pgtest.ts. */
function database(tables: Record<string, boolean>) {
  const asked: string[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    asked.push(sql);
    if (sql.includes('to_regclass')) return { rows: [{ there: String(params?.[0]) in tables }] };
    const from = sql.match(/FROM (\w+)/)?.[1];
    return { rows: from ? [{ some: tables[from] }] : [] };
  };
  return { q: { query } as unknown as MigrationQueryable, asked };
}

describe('a first installation that was cut off', () => {
  it.each([
    ['nothing at all', {}, false], ['only the note', { [NOTE]: true }, true], ['tables nobody used', { [NOTE]: true, users: false, messages: false }, true],
    ['somebody there', { [NOTE]: true, users: true }, false], ['messages there', { [NOTE]: true, users: false, messages: true }, false],
    ['no note', { users: false, messages: false }, false],
  ])('%s', async (_what, tables, goesOn) => {
    const { q, asked } = database(tables as Record<string, boolean>);
    expect(await installationCutOff(q)).toBe(goesOn);
    for (const sql of asked) expect(sql).toMatch(/^SELECT/);
  });

  it('an answer that says nothing is not taken for an empty table', async () => {
    const q = { query: async (sql: string) => ({ rows: sql.includes('to_regclass') ? [{ there: true }] : [] }) } as unknown as MigrationQueryable;
    expect(await installationCutOff(q)).toBe(false);
  });

  it('is noted only where there is nothing yet, and forgotten only where it was noted', async () => {
    const written = async (tables: Record<string, boolean>, run: (q: MigrationQueryable) => Promise<void>) => {
      const { q, asked } = database(tables);
      await run(q);
      return asked.filter((sql) => !sql.startsWith('SELECT')).map((sql) => sql.split(' ')[0]);
    };
    expect(await written({}, noteFirstInstallation)).toEqual(['CREATE']);
    expect(await written({ users: true }, noteFirstInstallation)).toEqual([]);
    expect(await written({ [NOTE]: true }, forgetFirstInstallation)).toHaveLength(1);
    expect(await written({}, forgetFirstInstallation)).toEqual([]);
  });
});
