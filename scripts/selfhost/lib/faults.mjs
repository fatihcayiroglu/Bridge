// scripts/selfhost/lib/faults.mjs
//
// Faults made on purpose, each on an installation of its own: the database and the server die in the middle of
// writing, the server dies in the middle of its migrations, a page of the database rots, and somebody deletes
// what they should not have. Real processes; a kill is not a power cut (the operating system lives on and
// writes its buffers), so nothing here is evidence about disks that lie about having written.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { REPO, sleep, waitFor } from './instance.mjs';
import { runPg } from '../../multinode/lib/cluster.mjs';
import { connectSocket, login, makeServer, register, request, sendMessage } from '../../multinode/lib/client.mjs';

const word = () => crypto.randomBytes(12).toString('hex');
const dataDir = (inst) => path.join(inst.pgDir, 'data');
const count = (inst, sql) => Number(inst.psql('bridge', sql));

function kill9(inst) {
  const pid = Number(fs.readFileSync(path.join(dataDir(inst), 'postmaster.pid'), 'utf8').split('\n')[0]);
  process.kill(pid, 'SIGKILL');
}

/** The children of a killed postmaster need a moment to notice; until then PostgreSQL refuses to start. */
async function pgBack(inst) {
  let last;
  for (let n = 0; n < 40; n++) {
    try { await inst.startPg(); return; } catch (e) { last = e; await sleep(250); }
  }
  throw last;
}

async function people(inst, tag) {
  const a = await register(inst.base, `${tag}a`);
  const b = await register(inst.base, `${tag}b`);
  return { a, b, ...(await makeServer(inst.base, a, [b])) };
}

function pgEnv(inst, extra = {}) {
  return {
    ...process.env, PATH: `${inst.pgBin}:${process.env.PATH}`,
    POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: String(inst.pgPort), POSTGRES_USER: 'bridge', POSTGRES_DB: 'bridge',
    POSTGRES_PASSWORD: `bridge-${inst.name}-pw`, PGPASSWORD: `bridge-${inst.name}-pw`, S3_BUCKET: '', ...extra,
  };
}

function schemaOf(inst) {
  const r = spawnSync(path.join(inst.pgBin, 'pg_dump'), ['-h', '127.0.0.1', '-p', String(inst.pgPort), '-U', 'bridge', '-d', 'bridge', '--schema-only', '--no-owner'],
    { env: pgEnv(inst), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(r.stderr);
  // pg_dump puts a random token into \restrict lines.
  return r.stdout.split('\n').filter((l) => l.trim() && !l.startsWith('--') && !/^\\(un)?restrict /.test(l));
}

async function started(newInstance, name) {
  const inst = newInstance(name);
  await inst.startPg({ fresh: true });
  await inst.startRedis();
  // The harness turns this off for speed; here writing is what is looked at.
  inst.psql('postgres', 'ALTER SYSTEM SET fsync = on');
  inst.psql('postgres', 'SELECT pg_reload_conf()');
  return inst;
}

export async function crash({ newInstance, record }) {
  const say = (id, name, ok, detail) => record('crash', id, name, ok ? 'PASS' : 'FAIL', detail);
  const inst = await started(newInstance, 'crash');
  await inst.start({ tag: 'before' });
  const { a, b, serverId, channelId } = await people(inst, 'cr');
  const sent = [];
  let dead = false;
  const talk = async (who) => {
    const socket = await connectSocket(inst.base, who.token);
    while (!dead) {
      const m = { ackId: `cr-${word()}`, content: `crash ${word()}`, who };
      sent.push(m);
      const ack = await Promise.race([sendMessage(socket, { channelId, serverId, content: m.content, ackId: m.ackId }), waitFor(() => dead, { timeoutMs: 60_000, intervalMs: 5 }).then(() => null)]);
      m.acked = Boolean(ack && !ack.error);
      await sleep(120);
    }
    socket.close();
  };
  const talking = [talk(a), talk(b)];
  await waitFor(() => sent.filter((m) => m.acked).length >= 24, { timeoutMs: 60_000, intervalMs: 5, label: '24 confirmed messages' });
  // Between a send and its answer.
  await waitFor(() => sent.some((m) => m.acked === undefined), { timeoutMs: 5_000, intervalMs: 1 });
  kill9(inst);
  inst.app.proc.kill('SIGKILL');
  dead = true;
  await Promise.all(talking);
  await waitFor(() => inst.app.exited, { label: 'server gone' });
  const confirmed = sent.filter((m) => m.acked);
  await pgBack(inst);
  const recovered = /not properly shut down/.test(fs.readFileSync(path.join(inst.pgDir, 'postgres.log'), 'utf8'));
  say('SH-CRASH-01', 'database and server killed while people write: the database recovers by itself', recovered, `${sent.length} sent, ${confirmed.length} confirmed before the kill`);
  await inst.start({ tag: 'after' });
  const times = (m) => count(inst, `SELECT count(*) FROM messages WHERE content = '${m.content}'`);
  const lost = confirmed.filter((m) => times(m) !== 1);
  say('SH-CRASH-02', 'every confirmed message is there, once', confirmed.length >= 24 && lost.length === 0, `${lost.length} of ${confirmed.length} missing or doubled`);
  // What a client does after such an interruption: send again what was not confirmed, and what may have been.
  const again = [...sent.filter((m) => !m.acked), ...confirmed.slice(-4)];
  for (const m of again) {
    m.socket = await connectSocket(inst.base, (await login(inst.base, m.who)).token);
    m.second = await sendMessage(m.socket, { channelId, serverId, content: m.content, ackId: m.ackId });
    m.socket.close();
  }
  const wrong = again.filter((m) => !m.second || m.second.error || times(m) !== 1);
  say('SH-CRASH-03', 'sending the same messages again makes no second copy', wrong.length === 0, `${again.length} sent again, ${wrong.length} wrong`);
  await inst.destroy();
}

/**
 * Holds whoever applies `file` inside its transaction, until `release`. It waits inside the database for the list
 * of migrations to appear: asked for from outside, a quick machine is through before the answer is there.
 */
function hold(inst, file) {
  const sql = `DO $hold$ BEGIN
    WHILE NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'schema_migrations' AND relkind = 'r') LOOP PERFORM pg_sleep(0.002); END LOOP;
    CREATE FUNCTION hold_here() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(3); RETURN NEW; END $$;
    CREATE TRIGGER hold_here BEFORE INSERT ON schema_migrations FOR EACH ROW WHEN (NEW.id = '${file}') EXECUTE FUNCTION hold_here();
  END $hold$`;
  spawn(path.join(inst.pgBin, 'psql'), ['-h', '127.0.0.1', '-p', String(inst.pgPort), '-U', 'bridge', '-d', 'bridge', '-qc', sql], { env: pgEnv(inst), stdio: 'ignore' });
}
const release = (inst) => inst.psql('bridge', 'DROP TRIGGER hold_here ON schema_migrations; DROP FUNCTION hold_here()');
const insideStep = (inst) => count(inst, "SELECT count(*) FROM pg_stat_activity WHERE datname = 'bridge' AND state = 'active' AND wait_event = 'PgSleep' AND query LIKE 'INSERT INTO schema_migrations%'");

export async function migrate({ newInstance, record, migrations }) {
  const say = (id, name, ok, detail) => record('migrate', id, name, ok ? 'PASS' : 'FAIL', detail);
  const inst = await started(newInstance, 'migrate');
  await inst.start({ tag: 'whole' });
  await inst.stop();
  const whole = schemaOf(inst);
  const done = () => {
    try { return count(inst, 'SELECT count(*) FROM schema_migrations WHERE rolled_back = FALSE'); } catch { return 0; }
  };
  const total = migrations.length;
  for (const [n, [what, at]] of [['server', 1], ['server', Math.floor(total / 3)], ['database', Math.floor(total * 0.7)]].entries()) {
    inst.psql('postgres', 'DROP DATABASE bridge WITH (FORCE)');
    inst.psql('postgres', 'CREATE DATABASE bridge OWNER bridge');
    hold(inst, migrations[at]);
    const boot = inst.start({ tag: `cut-${n}`, readyTimeoutMs: 20_000 }).then(() => 'ready', () => 'gone');
    await waitFor(() => insideStep(inst) > 0, { timeoutMs: 20_000, intervalMs: 5, label: `the server inside ${migrations[at]}` });
    if (what === 'database') kill9(inst);
    else inst.app.proc.kill('SIGKILL');
    const end = await boot;
    if (!inst.app.exited) await inst.stop({ signal: 'SIGKILL' });
    if (what === 'database') await pgBack(inst);
    await waitFor(() => insideStep(inst) === 0, { timeoutMs: 10_000 });
    const left = done();
    release(inst);
    say(`SH-MIG-${n}A`, `${what} killed in the middle of the migrations`, left === at && end !== 'ready', `${left} of ${total} applied; server: ${end}`);
    await inst.start({ tag: `on-${n}` });
    await inst.stop();
    const now = schemaOf(inst);
    const other = now.filter((l) => !whole.includes(l)).concat(whole.filter((l) => !now.includes(l)));
    say(`SH-MIG-${n}B`, 'the next start finishes them; the schema is that of an undisturbed installation', done() === total && other.length === 0 && now.length === whole.length, other.length ? other.slice(0, 3).join(' / ') : `${now.length} and ${whole.length} lines; ${done()} of ${total} applied`);
  }
  await inst.destroy();
}

export async function corrupt({ newInstance, record, workDir }) {
  const say = (id, name, ok, detail) => record('corrupt', id, name, ok ? 'PASS' : 'FAIL', detail);
  const inst = await started(newInstance, 'corrupt');
  inst.stopPg();
  // Checksums are on by default from PostgreSQL 18, which the images use; older ones need to be told.
  const state = () => runPg(path.join(inst.pgBin, 'pg_controldata'), ['-D', dataDir(inst)], { env: { ...process.env, LC_ALL: 'C' } });
  if (/checksum version:\s+0/.test(state())) runPg(path.join(inst.pgBin, 'pg_checksums'), ['--enable', '-D', dataDir(inst)]);
  await inst.startPg();
  await inst.start({ tag: 'before' });
  const { a, serverId, channelId } = await people(inst, 'co');
  const socket = await connectSocket(inst.base, a.token);
  const texts = [];
  for (let n = 0; n < 12; n++) {
    const content = `rot ${word()}`;
    if (await sendMessage(socket, { channelId, serverId, content, ackId: `co-${word()}` })) texts.push(content);
    await sleep(150);
  }
  socket.close();
  const env = pgEnv(inst, { BACKUP_ROOT: fs.mkdtempSync(path.join(workDir, 'corrupt-backups-')), UPLOADS_DIR: `${inst.uploads}/` });
  const backup = () => spawnSync('bash', [path.join(REPO, 'backup/backup.sh')], { env, encoding: 'utf8' });
  const list = () => fs.readdirSync(path.join(env.BACKUP_ROOT, 'postgres')).sort();
  const first = backup();
  const good = list();
  if (first.status !== 0) throw new Error(first.stderr);
  await inst.stop();
  const file = path.join(dataDir(inst), inst.psql('bridge', "SELECT pg_relation_filepath('messages')"));
  inst.stopPg();
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, crypto.randomBytes(64), 0, 64, 8192 - 512);
  fs.closeSync(fd);
  await inst.startPg();
  await sleep(1100); // the names of backups count seconds
  const second = backup();
  say('SH-ROT-01', 'a backup of a rotten database fails, and says so', second.status !== 0 && /invalid page|checksum/i.test(second.stderr), `exit ${second.status}: ${(second.stderr.match(/.*(invalid page|checksum).*/i) || [''])[0].slice(0, 120)}`);
  const extra = list().filter((f) => !good.includes(f) && !f.endsWith('.partial'));
  say('SH-ROT-02', 'it leaves no file that looks like a backup, and the earlier one stays', extra.length === 0 && good.every((f) => list().includes(f)), extra.join(', ') || good.join(', '));
  let answer = 'did not start';
  try {
    await inst.start({ tag: 'rotten' });
    const token = (await login(inst.base, a)).token;
    const r = await request(inst.base, 'GET', `/api/channels/${channelId}/messages`, { token });
    answer = `HTTP ${r.status}`;
    say('SH-ROT-03', 'the server answers with an error, not with a history that lacks messages', r.status >= 500, answer);
  } catch (e) {
    say('SH-ROT-03', 'the server answers with an error, not with a history that lacks messages', false, `${answer}: ${e.message}`);
  }
  await inst.stop();
  inst.psql('postgres', 'DROP DATABASE bridge WITH (FORCE)');
  inst.psql('postgres', 'CREATE DATABASE bridge OWNER bridge');
  const dump = path.join(env.BACKUP_ROOT, 'postgres', good.find((f) => f.endsWith('.sql.gz')));
  const back = spawnSync('bash', [path.join(REPO, 'backup/restore.sh'), dump], { env: { ...env, BRIDGE_RESTORE_CONFIRM: 'RESTORE' }, encoding: 'utf8' });
  await inst.start({ tag: 'restored' });
  const token = (await login(inst.base, a)).token;
  const r = await request(inst.base, 'GET', `/api/channels/${channelId}/messages`, { token });
  const missing = texts.filter((t) => !JSON.stringify(r.body).includes(t));
  say('SH-ROT-04', 'the earlier backup brings everything back', back.status === 0 && r.status === 200 && texts.length > 5 && missing.length === 0, `${texts.length - missing.length} of ${texts.length} messages`);
  await inst.destroy();
}

export async function pitr({ newInstance, record, workDir }) {
  const say = (id, name, ok, detail) => record('pitr', id, name, ok ? 'PASS' : 'FAIL', detail);
  const inst = await started(newInstance, 'pitr');
  // Next to the data directory, for PostgreSQL's own account writes there.
  const wal = path.join(inst.pgDir, 'wal-archive');
  const script = (name) => {
    const to = path.join(inst.pgDir, name);
    fs.copyFileSync(path.join(REPO, 'backup', name), to);
    fs.chmodSync(to, 0o755);
    return to;
  };
  inst.psql('postgres', 'ALTER SYSTEM SET archive_mode = on');
  inst.psql('postgres', `ALTER SYSTEM SET archive_command = 'WAL_ARCHIVE_DIR=${wal} sh ${script('archive-wal.sh')} %p %f'`);
  inst.stopPg();
  await inst.startPg();
  await inst.start({ tag: 'before' });
  const { a, serverId, channelId } = await people(inst, 'pi');
  const socket = await connectSocket(inst.base, a.token);
  const write = async (label) => {
    const content = `${label} ${word()}`;
    if (!(await sendMessage(socket, { channelId, serverId, content, ackId: `pi-${word()}` }))) throw new Error('not confirmed');
    return content;
  };
  const early = await write('before the base backup');
  const pathEnv = { ...process.env, PATH: `${inst.pgBin}:${process.env.PATH}`, PGPASSWORD: `bridge-${inst.name}-pw` };
  const sh = (args, extra = {}) => runPg('sh', args, { env: { ...pathEnv, ...extra } });
  const made = sh([script('base-backup.sh')], { BACKUP_ROOT: path.join(inst.pgDir, 'copies'), POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: String(inst.pgPort) });
  const base = made.match(/BASE_BACKUP=(.*)/)[1];
  const late = await write('after the base backup');
  await sleep(1200);
  const moment = inst.psql('bridge', "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'");
  await sleep(1200);
  // The accident, and life going on after it.
  inst.psql('bridge', `DELETE FROM messages WHERE "channelId" = '${channelId}'`);
  const after = await write('after the accident');
  socket.close();
  inst.psql('bridge', 'SELECT pg_switch_wal()');
  await waitFor(() => inst.psql('bridge', 'SELECT archived_count > 0 AND last_archived_wal >= pg_walfile_name(pg_switch_wal() - 1) FROM pg_stat_archiver') === 't', { timeoutMs: 30_000, label: 'archive caught up' }).catch(() => undefined);
  const failed = count(inst, 'SELECT failed_count FROM pg_stat_archiver');
  say('SH-PITR-01', 'every change is archived as it happens', failed === 0 && fs.readdirSync(wal).length > 1, `${fs.readdirSync(wal).length} files, ${failed} failures`);
  await inst.stop();
  inst.stopPg();
  const tool = script('restore-to-time.sh');
  const fresh = path.join(inst.pgDir, 'data-at-moment');
  let refused = '';
  try { sh([tool, base, wal, moment, dataDir(inst)]); } catch (e) { refused = e.message; }
  say('SH-PITR-02', 'the tool refuses to write over a data directory in use', /is not empty/.test(refused), (refused.match(/refused: .*/) || ['it did not'])[0].replace(inst.pgDir, '…'));
  sh([tool, base, wal, moment, fresh]);
  fs.renameSync(dataDir(inst), path.join(inst.pgDir, 'data-damaged'));
  fs.renameSync(fresh, dataDir(inst));
  await inst.startPg();
  await waitFor(() => inst.psql('bridge', 'SELECT pg_is_in_recovery()') === 'f', { label: 'recovery finished' });
  await inst.start({ tag: 'at-moment' });
  const r = await request(inst.base, 'GET', `/api/channels/${channelId}/messages`, { token: (await login(inst.base, a)).token });
  const body = JSON.stringify(r.body);
  say('SH-PITR-03', 'back at the moment before the accident: what was deleted is there, what came later is not', body.includes(early) && body.includes(late) && !body.includes(after), `before the copy ${body.includes(early)}, after the copy ${body.includes(late)}, after the accident ${body.includes(after)}`);
  await inst.stop();
  inst.stopPg();
  // A moment the archive does not reach.
  const beyond = path.join(inst.pgDir, 'data-beyond');
  sh([tool, base, wal, '2199-01-01 00:00:00+00', beyond]);
  fs.renameSync(dataDir(inst), path.join(inst.pgDir, 'data-moment'));
  fs.renameSync(beyond, dataDir(inst));
  // `pg_ctl -w start` can come back while PostgreSQL still replays the archive and already takes read-only
  // connections (hot standby); it stops only once the archive runs out short of the moment. So what is checked is
  // whether it ever comes out of recovery as a database to work with, not whether it answered once on the way.
  let up = true;
  try { await inst.startPg(); } catch { up = false; }
  if (up) {
    up = await waitFor(() => inst.psql('bridge', 'SELECT pg_is_in_recovery()') === 'f', { timeoutMs: 30_000, label: 'out of recovery' })
      .then(() => true, () => false);
  }
  const pgLog = (() => { try { return fs.readFileSync(path.join(inst.pgDir, 'postgres.log'), 'utf8'); } catch { return ''; } })();
  const why = /recovery ended before configured recovery target was reached/.test(pgLog) ? 'PostgreSQL stopped: the archive ends before that moment' : 'PostgreSQL did not start';
  say('SH-PITR-04', 'a moment the archive does not reach is refused, not answered with less', !up, up ? 'it came out of recovery' : why);
  await inst.destroy();
}

/** What people had, in the words of the database; compared between an undisturbed and a cut upgrade. */
const HELD = ['users', 'servers', 'channels', 'members', 'messages'];
const held = (inst) => HELD.map((t) => `${t} ${inst.psql('bridge', `SELECT count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM ${t} t`)}`);

/**
 * An installation of the previous release with data in it, upgraded by this one, and cut off on the way.
 * Where it is cut is not left to chance: a trigger on the list of applied migrations holds the server inside
 * the transaction of the one that is wanted.
 */
export async function upgradeCut({ newInstance, record, migrations, previousDir }) {
  const say = (id, name, ok, detail) => record('upgradecut', id, name, ok ? 'PASS' : 'FAIL', detail);
  const inst = await started(newInstance, 'upgradecut');
  await inst.start({ releaseDir: previousDir, tag: 'previous' });
  const { a, serverId, channelId } = await people(inst, 'uc');
  const socket = await connectSocket(inst.base, a.token);
  const texts = [];
  for (let n = 0; n < 12; n++) {
    const content = `kept ${word()}`;
    if (await sendMessage(socket, { channelId, serverId, content, ackId: `uc-${word()}` })) texts.push(content);
    await sleep(150);
  }
  socket.close();
  await inst.stop();
  inst.psql('postgres', 'CREATE DATABASE previous TEMPLATE bridge OWNER bridge');
  const again = () => {
    inst.psql('postgres', 'DROP DATABASE bridge WITH (FORCE)');
    inst.psql('postgres', 'CREATE DATABASE bridge TEMPLATE previous OWNER bridge');
  };
  const done = () => count(inst, 'SELECT count(*) FROM schema_migrations WHERE rolled_back = FALSE');
  const had = done();
  const applied = new Set(inst.psql('bridge', 'SELECT id FROM schema_migrations WHERE rolled_back = FALSE').split('\n'));
  const pending = migrations.filter((f) => !applied.has(f));
  if (!pending.length) {
    record('upgradecut', 'SH-UPCUT-00', 'the previous build is older than this one', 'BLOCKED', `both have ${had} migrations; pass --previous with an older one`);
    await inst.destroy();
    return;
  }
  const upgrade = async (tag) => { await inst.start({ tag }); await inst.stop(); return { schema: schemaOf(inst), held: held(inst) }; };
  const whole = await upgrade('whole');
  const same = (now) => {
    const other = now.schema.filter((l) => !whole.schema.includes(l)).concat(whole.schema.filter((l) => !now.schema.includes(l)));
    const rows = now.held.filter((l, i) => l !== whole.held[i]);
    const ok = done() === migrations.length && !other.length && now.schema.length === whole.schema.length && !rows.length;
    return [ok, [...other.slice(0, 2), ...rows].join(' / ') || `${had} → ${done()} migrations, ${now.schema.length} lines of schema and ${HELD.join(', ')} the same`];
  };

  const waiting = (what) => waitFor(() => count(inst, `SELECT count(*) FROM pg_stat_activity WHERE datname = 'bridge' AND ${what}`) > 0, { timeoutMs: 30_000, intervalMs: 20, label: what });
  const points = [...new Set([0, Math.floor(pending.length / 2), pending.length - 1])].flatMap((at) => [['server', at], ['database', at]]);
  for (const [n, [what, at]] of points.entries()) {
    again();
    hold(inst, pending[at]);
    await waitFor(() => count(inst, "SELECT count(*) FROM pg_trigger WHERE tgname = 'hold_here'") > 0, { label: 'the hold' });
    const boot = inst.start({ tag: `cut-${n}`, readyTimeoutMs: 20_000 }).then(() => 'ready', () => 'gone');
    await waitFor(() => insideStep(inst) > 0, { timeoutMs: 30_000, intervalMs: 5, label: `the server inside ${pending[at]}` });
    if (what === 'database') kill9(inst);
    else inst.app.proc.kill('SIGKILL');
    const end = await boot;
    if (!inst.app.exited) await inst.stop({ signal: 'SIGKILL' });
    if (what === 'database') await pgBack(inst);
    else await waitFor(() => insideStep(inst) === 0, { timeoutMs: 10_000 });
    const left = done();
    release(inst);
    say(`SH-UPCUT-${n}A`, `${what} killed inside ${pending[at]}: that step is undone, the ones before it stay`, left === had + at && end !== 'ready', `${left} of ${migrations.length} applied; server: ${end}`);
    const [ok, detail] = same(await upgrade(`on-${n}`));
    say(`SH-UPCUT-${n}B`, 'the next start finishes the upgrade: schema and data are those of an undisturbed one', ok, detail);
  }

  // The server dies while PostgreSQL still works on one of its statements: PostgreSQL does not notice.
  again();
  const holder = spawn(path.join(inst.pgBin, 'psql'), ['-h', '127.0.0.1', '-p', String(inst.pgPort), '-U', 'bridge', '-d', 'bridge', '-qc', 'BEGIN; LOCK TABLE messages IN ACCESS SHARE MODE; SELECT pg_sleep(600)'], { env: pgEnv(inst), stdio: 'ignore' });
  await waiting("wait_event = 'PgSleep'");
  const first = inst.start({ tag: 'orphan', readyTimeoutMs: 20_000 }).catch(() => undefined);
  await waiting("wait_event_type = 'Lock' AND wait_event = 'relation'");
  const left = inst.psql('bridge', "SELECT pid FROM pg_stat_activity WHERE datname = 'bridge' AND wait_event = 'relation'").split('\n')[0];
  inst.app.proc.kill('SIGKILL');
  await first;
  const second = inst.start({ tag: 'after-orphan' }).then(() => 'ready', (e) => e.message);
  await sleep(3000);
  const others = count(inst, `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> ${left} AND EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = ${left} AND state = 'active')`);
  holder.kill();
  inst.psql('postgres', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE wait_event = 'PgSleep'");
  const came = await second;
  say('SH-UPCUT-O1', 'a statement of a killed server that still runs keeps the next server out of the schema', others === 0, others ? 'the next one had the lock while it ran' : 'the next one waited');
  await inst.stop();
  const [fine, how] = same({ schema: schemaOf(inst), held: held(inst) });
  say('SH-UPCUT-O2', 'and the next server then finishes the upgrade', came === 'ready' && fine, came === 'ready' ? how : came);

  // The operator's command, several times at once and next to a starting server.
  again();
  const command = (n) => new Promise((resolve) => {
    const p = spawn(process.execPath, ['server/dist/db/migrate-postgres.js', 'up'], { cwd: REPO, env: inst.env() });
    let text = '';
    p.stdout.on('data', (d) => { text += d; });
    p.stderr.on('data', (d) => { text += d; });
    p.on('exit', (code) => resolve({ n, code, text }));
  });
  const booted = inst.start({ tag: 'together' }).then(() => 'ready', (e) => e.message);
  const ran = await Promise.all([1, 2, 3].map(command));
  const up = await booted;
  await inst.stop();
  const log = fs.readFileSync(inst.logPath('together'), 'utf8').split('\n').filter((l) => l.includes('"db.migration.applied"'));
  const by = (f) => ran.filter((r) => r.text.includes(`Applied: ${f}`)).length + log.filter((l) => l.includes(f)).length;
  const twice = pending.filter((f) => by(f) !== 1);
  const failed = ran.filter((r) => r.code !== 0);
  say('SH-UPCUT-P1', 'three `migrate-postgres up` next to a starting server: none fails and every migration runs once', up === 'ready' && !failed.length && !twice.length,
    failed.length ? `${failed.length} failed: ${failed[0].text.trim().split('\n').slice(-1)[0].slice(0, 160)}` : up !== 'ready' ? up : twice.map((f) => `${f} ×${by(f)}`).join(', ') || `${pending.length} migrations`);
  if (up === 'ready') {
    const [ok, detail] = same({ schema: schemaOf(inst), held: held(inst) });
    say('SH-UPCUT-P2', 'the result is that of an undisturbed upgrade', ok, detail);
  }

  await inst.start({ tag: 'read-back' });
  const r = await request(inst.base, 'GET', `/api/channels/${channelId}/messages`, { token: (await login(inst.base, a)).token });
  const missing = texts.filter((t) => !JSON.stringify(r.body).includes(t));
  say('SH-UPCUT-R', 'who wrote before the upgrade signs in and reads it all', r.status === 200 && texts.length > 5 && !missing.length, `${texts.length - missing.length} of ${texts.length} messages`);
  await inst.destroy();
}
