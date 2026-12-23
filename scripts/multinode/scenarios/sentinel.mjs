// Redis behind three sentinels: the master dies, comes back as a replica, and the next one hangs. No Bridge node is
// restarted. Both Redis servers listen on one port on their own loopback address, like two machines.
//
// The scenario owns its Redis servers and sentinels; the nodes run on them only while it lasts.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { portOpen, sleep, waitFor } from '../lib/cluster.mjs';
import { connectSocket, csrfToken, fakeIp, makeServer, nextEvent, register, request, rnd } from '../lib/client.mjs';

const PORT = 56390;
const HOSTS = ['127.0.0.2', '127.0.0.3'];
const SENTINELS = [56391, 56392, 56393];
const PASSWORD = 'mn-redis-password';
const owned = new Map();

async function start(cluster, name, host, port, args) {
  if (await portOpen(port, host)) throw new Error(`${name}: port occupied; refusing to attach`);
  const child = spawn('redis-server', [...args, '--logfile', path.join(cluster.logs, `${name}.log`)], { stdio: 'ignore' });
  child.once('error', () => { /* seen as a port that never opens */ });
  owned.set(name, child);
  await waitFor(() => portOpen(port, host), { label: name, timeoutMs: 8000 });
}
async function stop(name, signal = 'SIGKILL') {
  const child = owned.get(name);
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGCONT');
  child.kill(signal);
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, { label: `${name} exit`, timeoutMs: 5000 });
}
const startRedis = (cluster, host, of) => {
  const dir = path.join(cluster.workDir, `redis-${host}`);
  fs.mkdirSync(dir, { recursive: true });
  return start(cluster, `redis-${host}`, host, PORT, [
    '--port', String(PORT), '--bind', host, '--save', '', '--appendonly', 'no', '--dir', dir, '--replica-announce-ip', host,
    '--requirepass', PASSWORD, '--masterauth', PASSWORD, ...(of ? ['--replicaof', `${of} ${PORT}`] : []),
  ]);
};
const cli = (host, port, ...args) => spawnSync('redis-cli', ['-h', host, '-p', String(port), ...args],
  { encoding: 'utf8', timeout: 2000, env: { ...process.env, REDISCLI_AUTH: port === PORT ? PASSWORD : '' } }).stdout?.trim() ?? '';
const role = (host) => cli(host, PORT, 'ROLE').split('\n')[0];
const named = () => SENTINELS.map(port => cli('127.0.0.1', port, 'SENTINEL', 'get-master-addr-by-name', 'bridge').split('\n')[0]);

export async function run({ cluster, record, measure }) {
  const [first, second] = HOSTS;
  await startRedis(cluster, first);
  await startRedis(cluster, second, first);
  for (const port of SENTINELS) {
    const conf = path.join(cluster.workDir, `sentinel-${port}.conf`);
    fs.writeFileSync(conf, [
      `port ${port}`, 'bind 127.0.0.1', `dir ${cluster.workDir}`, `sentinel monitor bridge ${first} ${PORT} 2`,
      `sentinel auth-pass bridge ${PASSWORD}`, 'sentinel down-after-milliseconds bridge 2000', 'sentinel failover-timeout bridge 6000', '',
    ].join('\n'));
    await start(cluster, `sentinel-${port}`, '127.0.0.1', port, [conf, '--sentinel']);
  }
  await waitFor(() => SENTINELS.every(port => {
    const text = cli('127.0.0.1', port, 'SENTINEL', 'master', 'bridge').split('\n');
    const value = key => text[text.indexOf(key) + 1];
    return value('num-slaves') === '1' && value('num-other-sentinels') === '2';
  }), { label: 'sentinels know each other', timeoutMs: 30_000 });

  const env = {
    REDIS_URL: `redis://:${PASSWORD}@bridge-redis:${PORT}`,
    // The first one is dead from the start: a list of sentinels is only useful when one may be missing.
    REDIS_SENTINELS: ['127.0.0.1:1', ...SENTINELS.map(port => `127.0.0.1:${port}`)].join(','),
    REDIS_SENTINEL_MASTER: 'bridge',
  };
  for (const name of cluster.nodeNames) { await cluster.killNode(name); await cluster.startNode(name, env); }
  const started = cluster.nodeNames.map(name => cluster.nodes.get(name).proc.pid);

  const url = name => cluster.nodeUrl(name);
  const alice = await register(url('A'), 'sn');
  const bob = await register(url('B'), 'sn');
  const { serverId, channelId } = await makeServer(url('A'), alice, [bob]);
  let sockets = {};
  /** Clients reconnect on their own; so does this pair. */
  const connected = async () => {
    for (const [key, node, user] of [['a', 'A', alice], ['b', 'B', bob]]) {
      if (sockets[key]?.connected) continue;
      sockets[key]?.close();
      sockets[key] = await connectSocket(url(node), user.token);
      sockets[key].emit('channel:join', channelId);
      await sleep(200);
    }
  };
  const works = async () => {
    const answers = await Promise.all(cluster.nodeNames.map(async name => (await fetch(`${url(name)}/api/health/ready`)).status));
    const user = await register(url('C'), 'snp');
    const token = await csrfToken(url('A'), user.token);
    const me = await request(url('B'), 'GET', '/api/me', { token: user.token, ip: fakeIp() });
    await connected();
    const content = `sn-${rnd()}`;
    const seen = nextEvent(sockets.b, 'message:new', m => m?.content === content, 2_000);
    sockets.a.emit('message:send', { channelId, serverId, content, ackId: `sn-${rnd()}` });
    const delivered = Boolean(await seen);
    return { ok: answers.every(s => s === 200) && Boolean(token) && me.status === 200 && delivered, answers, me: me.status, delivered };
  };
  const again = async (label, from) => {
    let last;
    try {
      await waitFor(async () => { last = await works().catch(err => ({ ok: false, error: err.message })); return last.ok; }, { timeoutMs: 60_000, intervalMs: 250 });
    } catch { /* judged below */ }
    if (last?.ok) measure(`sentinel.${label}_ms`, Date.now() - from, 'ms', 'master lost → three nodes ready, sign-up, CSRF, API and a message from A to B');
    return last;
  };
  const key = `mn:sentinel:${rnd()}`;

  const before = await works().catch(err => ({ ok: false, error: err.message }));
  record('SN-01', 'nodes find the master through the sentinels, with one address in the list dead', before.ok && role(first) === 'master' ? 'PASS' : 'FAIL', JSON.stringify(before));
  cli(first, PORT, 'SET', key, 'kept');
  await waitFor(() => cli(second, PORT, 'GET', key) === 'kept', { label: 'replication', timeoutMs: 5000 });

  // ── The master dies ──────────────────────────────────────────────────────
  let from = Date.now();
  await stop(`redis-${first}`);
  await sleep(500);
  const without = await request(url('B'), 'GET', '/api/me', { token: bob.token, ip: fakeIp() }).then(r => r.status, () => 'error');
  record('SN-02', 'between the masters nothing succeeds without Redis authority', without !== 200 ? 'PASS' : 'FAIL', `GET /api/me ${without}`);
  const afterDeath = await again('failover', from);
  record('SN-03', 'the master is killed: every node works on the new one', afterDeath?.ok && role(second) === 'master' ? 'PASS' : 'FAIL',
    `${Date.now() - from} ms; ${JSON.stringify(afterDeath)}; sentinels name ${named()}`);
  record('SN-04', 'what was replicated is still there', cli(second, PORT, 'GET', key) === 'kept' ? 'PASS' : 'FAIL');

  // ── It comes back, believing it is the master ────────────────────────────
  await startRedis(cluster, first);
  await waitFor(() => role(first) === 'slave', { label: 'the old master to follow', timeoutMs: 40_000 }).catch(() => undefined);
  const afterReturn = await works().catch(err => ({ ok: false, error: err.message }));
  // Connections of the nodes: neither a sentinel nor this redis-cli.
  const clients = host => ['normal', 'pubsub'].flatMap(type => cli(host, PORT, 'CLIENT', 'LIST', 'TYPE', type).split('\n'))
    .filter(line => line.startsWith('id=') && !line.includes(' name=sentinel-') && !line.includes(' cmd=client|list')).length;
  record('SN-05', 'the old master returns as a replica and no node talks to it',
    afterReturn.ok && role(first) === 'slave' && clients(first) === 0 && clients(second) > 0 ? 'PASS' : 'FAIL',
    `role=${role(first)}; clients old=${clients(first)} new=${clients(second)}`);

  // ── The new master hangs: connections stay open, nothing answers ─────────
  await waitFor(() => cli(second, PORT, 'INFO', 'replication').includes('state=online'), { label: 'replica online', timeoutMs: 20_000 });
  // A sentinel does not fail over to a server again before twice its failover timeout.
  await sleep(13_000);
  from = Date.now();
  owned.get(`redis-${second}`).kill('SIGSTOP');
  const afterHang = await again('hung_master', from);
  record('SN-06', 'the master hangs with its connections open: every node leaves it', afterHang?.ok && role(first) === 'master' ? 'PASS' : 'FAIL',
    `${Date.now() - from} ms; ${JSON.stringify(afterHang)}; sentinels name ${named()}`);
  owned.get(`redis-${second}`).kill('SIGCONT');
  await waitFor(() => role(second) === 'slave', { label: 'the woken server to follow', timeoutMs: 40_000 }).catch(() => undefined);
  await sleep(1_000);
  const afterWaking = await works().catch(err => ({ ok: false, error: err.message }));
  record('SN-07', 'the woken server becomes a replica and no node is left on it', afterWaking.ok && role(second) === 'slave' && clients(second) === 0 && clients(first) > 0 ? 'PASS' : 'FAIL',
    `role=${role(second)}; clients old=${clients(second)} new=${clients(first)}`);

  const same = cluster.nodeNames.every((name, i) => cluster.nodes.get(name).proc.pid === started[i] && !cluster.nodes.get(name).exited);
  record('SN-08', 'no Bridge node was restarted', same ? 'PASS' : 'FAIL');
  Object.values(sockets).forEach(s => s.close());
  sockets = {};
}

/** Back to the one Redis of the cluster: the harness starts the nodes again. */
export async function cleanup({ cluster }) {
  for (const name of cluster.nodeNames) await cluster.killNode(name);
  for (const name of owned.keys()) await stop(name);
  owned.clear();
}
