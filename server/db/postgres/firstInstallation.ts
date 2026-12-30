// server/db/postgres/firstInstallation.ts
//
// A first installation takes a few seconds and well over a hundred steps. A server killed in between used to
// leave a schema that the upgrade guard (upgradePreflight.ts) rightly refuses, so it never started again.
// Whoever starts on an empty database now says so in the database first, and takes that back when everything
// is applied. Only such a note, together with there being nobody's data yet, lets a start go on where the
// last one stopped; every other incomplete schema still meets the guard.
//
// Callers hold the schema lock.

import type { MigrationQueryable } from './versionedMigrations';

const NOTE = 'bridge_first_installation';

async function exists(q: MigrationQueryable, table: string): Promise<boolean> {
  const { rows } = await q.query<{ there: boolean }>(
    'SELECT to_regclass(format(\'%I.%I\', current_schema(), $1::text)) IS NOT NULL AS there', [table],
  );
  return rows[0]?.there === true;
}

async function holdsRows(q: MigrationQueryable, table: 'users' | 'messages'): Promise<boolean> {
  if (!(await exists(q, table))) return false;
  const { rows } = await q.query<{ some: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${table}) AS some`);
  return rows[0]?.some !== false;
}

/** Whether an earlier start of ours was cut off while it set up a database that nobody has used yet. Reads only. */
export async function installationCutOff(q: MigrationQueryable): Promise<boolean> {
  if (!(await exists(q, NOTE))) return false;
  return !(await holdsRows(q, 'users')) && !(await holdsRows(q, 'messages'));
}

/** To be called after the upgrade guard has let the database through and before anything is changed in it. */
export async function noteFirstInstallation(q: MigrationQueryable): Promise<void> {
  if (await exists(q, 'users')) return;
  await q.query(`CREATE TABLE IF NOT EXISTS ${NOTE} (started_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
}

/** Everything is applied. */
export async function forgetFirstInstallation(q: MigrationQueryable): Promise<void> {
  if (await exists(q, NOTE)) await q.query(`DROP TABLE ${NOTE}`);
}
