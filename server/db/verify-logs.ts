// server/db/verify-logs.ts
//
// Whether the sealed logs are still what was written: the administration log and those of all communities. For a cron
// job, and for a database that was restored from a backup. Reads only.
//
//   DATABASE_URL=… AUDIT_LOG_KEY=… [AUDIT_LOG_PREVIOUS_KEYS=…] [AUDIT_LOG_HEADS_FILE=…] node dist/db/verify-logs.js
//
// The report is the last line on stdout, as JSON, after what the server's modules log. Ends with 0 if nothing contradicts the logs, 1 if something does, 2 if it could not be found out.

import db from './loader';
import { Auth } from './repositories';

export async function verifyLogs() {
  const administration = await Auth.verifyAdminLog();
  const communities = await Auth.verifyAuditLogs();
  return { intact: administration.intact && communities.intact, administration, communities };
}

async function main(): Promise<number> {
  const pool = (db as unknown as { _pool?: import('pg').Pool })._pool;
  if (!pool) throw new Error('DATABASE_URL is required');
  let report: Awaited<ReturnType<typeof verifyLogs>>;
  try {
    report = await verifyLogs();
  } finally {
    await pool.end();
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return report.intact ? 0 : 1;
}

if (require.main === module) {
  main().then((code) => { process.exit(code); }, (err: Error) => {
    process.stderr.write(`The logs could not be verified: ${err.message}\n`);
    process.exit(2);
  });
}
