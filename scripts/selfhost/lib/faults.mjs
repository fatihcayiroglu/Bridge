// scripts/selfhost/lib/faults.mjs
//
// Faults made on purpose, each on an installation of its own: the database and the server die in the middle of
// writing, the server dies in the middle of its migrations, a page of the database rots, and somebody deletes
// what they should not have. Real processes; a kill is not a power cut (the operating system lives on and
// writes its buffers), so nothing here is evidence about disks that lie about having written.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
    const boot = inst.start({ tag: `cut-${n}`, readyTimeoutMs: 20_000 }).then(() => 'ready', () => 'gone');
    while (done() < at && !inst.app.exited) await sleep(1);
    if (what === 'database') kill9(inst);
    else inst.app.proc.kill('SIGKILL');
    const end = await boot;
    if (!inst.app.exited) await inst.stop({ signal: 'SIGKILL' });
    if (what === 'database') await pgBack(inst);
    const left = done();
    say(`SH-MIG-${n}A`, `${what} killed in the middle of the migrations`, left >= at && left < total && end !== 'ready', `${left} of ${total} applied; server: ${end}`);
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
  let up = true;
  try { await inst.startPg(); } catch { up = false; }
  say('SH-PITR-04', 'a moment the archive does not reach is refused, not answered with less', !up, up ? 'it started' : 'PostgreSQL did not start');
  await inst.destroy();
}
