// scripts/medialab/lib/turn.mjs
//
// A real coturn TURN server for the media lab, using the same shared-secret
// (REST API / `use-auth-secret`) scheme Bridge issues credentials for
// (server/lib/turnConfig.ts). TLS/DTLS listeners are disabled: the lab has no
// certificate a browser would accept, so `turns:` is NOT exercised here.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { TURN_IP } from './net.mjs';

export const TURN_PORT = 3478;

export class Turn {
  constructor(workDir) {
    this.workDir = workDir;
    this.secret = crypto.randomBytes(24).toString('hex');
    this.proc = null;
    this.history = [];
  }

  static available() {
    return spawnSync('sh', ['-c', 'command -v turnserver'], { encoding: 'utf8' }).status === 0;
  }

  version() {
    const r = spawnSync('turnserver', ['--version'], { encoding: 'utf8' });
    return (r.stdout || r.stderr || '').trim().split('\n')[0];
  }

  /** `faketime` (e.g. '+25h') runs coturn with a shifted clock: REST-API
   *  credentials issued "now" by Bridge then look expired to coturn. */
  async start({ faketime } = {}) {
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      const listeners = inspectListeners();
      assertOwnedListeners(listeners, this.proc.pid);
      if (!listeners.some((l) => l.protocol === 'udp') ||
          !listeners.some((l) => l.protocol === 'tcp')) {
        throw new Error('running TURN process has incomplete listener evidence');
      }
      return;
    }
    // SO_REUSEPORT means even a TURN server with an identical lab address
    // may belong to a different run. Never kill a process just because its
    // argv mentions this address; an occupied port is a hard collision.
    if (this.proc) throw new Error('previous TURN process has not been verified stopped');
    await this.clearForeignListeners();
    const log = path.join(this.workDir, 'logs', 'coturn.log');
    const args = [
      '-n', '--no-cli', '--no-tls', '--no-dtls',
      `--listening-ip=${TURN_IP}`, `--relay-ip=${TURN_IP}`, `--listening-port=${TURN_PORT}`,
      '--min-port=50000', '--max-port=50999',
      '--use-auth-secret', `--static-auth-secret=${this.secret}`, '--realm=bridge.medialab',
      '--fingerprint', '--no-multicast-peers', '--simple-log', '--verbose', `--log-file=${log}`,
      // mediasoup lives on another address of this host; private ranges are
      // coturn's default "allowed" set, loopback is explicitly not needed.
      '--pidfile', path.join(this.workDir, 'coturn.pid'),
    ];
    // Own process group: `faketime` forks turnserver as a child, so killing
    // the wrapper alone leaves a TURN server running with a shifted clock.
    const child = faketime
      ? spawn('faketime', ['-f', faketime, 'turnserver', ...args], { stdio: 'ignore', detached: true })
      : spawn('turnserver', args, { stdio: 'ignore', detached: true });
    this.proc = child;
    let spawnFailed = false;
    // A missing executable emits an async error, not a synchronous throw.
    // Do not let an unhandled error crash the laboratory before teardown.
    child.once('error', () => { spawnFailed = true; });
    this.history.push({ event: faketime ? `start(faketime ${faketime})` : 'start', at: Date.now() });
    const deadline = Date.now() + 10_000;
    try {
      // Confirm the process exists before dialing. A failed spawn must not
      // wait on a network connection to an endpoint that will never open.
      await once(child, 'spawn');
      while (Date.now() < deadline) {
        if (spawnFailed || child.exitCode !== null || child.signalCode !== null) {
          throw new Error('coturn exited before startup verification');
        }
        if (await tcpOpen(TURN_IP, TURN_PORT, Math.min(1_000, Math.max(1, deadline - Date.now())))) {
          const listeners = inspectListeners();
          // Require attributable UDP and TCP sockets. A port reachable over
          // TCP is not proof that the coturn instance we just spawned owns it.
          if (listeners.length) {
            assertOwnedListeners(listeners, child.pid);
            if (listeners.some((l) => l.protocol === 'udp') &&
                listeners.some((l) => l.protocol === 'tcp')) return;
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('coturn startup verification timed out');
    } catch (err) {
      // Best effort to terminate ONLY the child process group created here;
      // never clean a port by killing arbitrary listeners.
      if (!Number.isSafeInteger(child.pid)) this.proc = null; // spawn failed: no owned OS process
      else { try { await this.stop(); } catch { /* keep original start failure */ } }
      throw err;
    }
  }

  async stop(signal = 'SIGKILL') {
    if (!this.proc) return;
    if (!['SIGKILL', 'SIGTERM', 'SIGINT'].includes(signal)) throw new TypeError('unsupported TURN stop signal');
    const child = this.proc;
    const pid = child.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('TURN process identity missing');
    const leaderGroup = processGroup(pid);
    let verified = leaderGroup === pid && child.exitCode === null && child.signalCode === null;
    if (!verified) {
      // faketime may exit while a child retains the original process group.
      // Prove the group still contains the TURN listener before signaling it.
      // A recycled PID is never sufficient evidence of ownership.
      if (leaderGroup !== null) throw new Error('TURN process group ownership not verified');
      const listeners = inspectListeners();
      verified = listeners.some((l) => l.pids.some((p) => processGroup(p) === pid));
      if (!verified && groupAlive(pid)) throw new Error('TURN process group ownership not verified');
    }
    if (verified) {
      try { process.kill(-pid, signal); }
      catch (err) { if (err?.code !== 'ESRCH') throw new Error('TURN owned process group signal failed'); }
    }
    const deadline = Date.now() + 5_000;
    do {
      const remaining = inspectListeners();
      if (!remaining.length && !groupAlive(pid)) {
        this.proc = null;
        this.history.push({ event: `stop:${signal}`, at: Date.now() });
        return;
      }
      // An unowned listener cannot be removed by this controller; fail
      // rather than report a clean shutdown or touch the foreign process.
      if (remaining.some((l) => l.pids.length === 0 || l.pids.some((p) => processGroup(p) !== pid))) {
        throw new Error('TURN endpoint still has an unowned listener');
      }
      await new Promise((r) => setTimeout(r, 50));
    } while (Date.now() < deadline);
    throw new Error('TURN shutdown could not be verified');
  }

  /** Read-only collision gate; NEVER terminate a different invocation. */
  async clearForeignListeners() {
    if (inspectListeners().length) throw new Error('TURN endpoint already occupied by another process');
  }

  /** Allocations currently held, from coturn's own log (evidence only). */
  logTail(lines = 200) {
    try {
      const all = fs.readFileSync(path.join(this.workDir, 'logs', 'coturn.log'), 'utf8').split('\n');
      return all.slice(-lines);
    } catch { return []; }
  }

  /** Counts of allocation/auth events in coturn's verbose log (no credentials). */
  logSummary() {
    let text = '';
    try { text = fs.readFileSync(path.join(this.workDir, 'logs', 'coturn.log'), 'utf8'); } catch { /* none */ }
    const lines = text.split('\n');
    const count = (re) => lines.filter((l) => re.test(l)).length;
    return {
      allocateOk: count(/ALLOCATE processed, success/),
      allocateError: count(/ALLOCATE processed, error/),
      unauthorized: count(/processed, error 401|error 401|Unauthorized/),
      staleOrExpired: count(/error 438|Stale|expired/i),
      permissionOk: count(/CREATE_PERMISSION processed, success/),
      channelBindOk: count(/CHANNEL_BIND processed, success/),
      sessionsClosed: count(/closed \(2nd stage\)/),
      tcpRelayed: count(/TCP|tcp/),
    };
  }
}

/** Inspect both UDP and TCP sockets; unknown ownership is NOT "no listener". */
function inspectListeners() {
  const r = spawnSync('ss', ['-lntupH', `src ${TURN_IP}:${TURN_PORT}`], {
    encoding: 'utf8', timeout: 3000,
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    throw new Error('TURN endpoint inspection unavailable');
  }
  return r.stdout.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => ({
    protocol: line.split(/\s+/)[0].toLowerCase(),
    pids: [...new Set([...line.matchAll(/\bpid=(\d+)/g)].map((m) => Number(m[1])))],
  }));
}

function assertOwnedListeners(listeners, groupId) {
  if (!Number.isSafeInteger(groupId) || groupId <= 1) throw new Error('TURN group identity missing');
  if (listeners.some((l) => !['tcp', 'udp'].includes(l.protocol) || !l.pids.length ||
      l.pids.some((pid) => processGroup(pid) !== groupId))) {
    throw new Error('TURN port is not exclusively owned by this run');
  }
}

function processGroup(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    // /proc/<pid>/stat: "pid (comm) state ppid pgrp ..."; comm may have spaces.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const group = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    return Number.isSafeInteger(group) && group > 1 ? group : null;
  } catch { return null; }
}

function groupAlive(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try { process.kill(-pgid, 0); return true; }
  catch (err) { return err?.code !== 'ESRCH'; }
}

function tcpOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    s.setTimeout(timeoutMs, () => { s.destroy(); resolve(false); });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}
