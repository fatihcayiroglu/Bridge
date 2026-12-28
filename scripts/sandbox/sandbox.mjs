#!/usr/bin/env node
// scripts/sandbox/sandbox.mjs — a throwaway Bridge to develop against (D10-40-13).
//
//   npm run sandbox                 starts it, fills it with made-up data and prints how to use it
//   npm run sandbox -- --keep       keeps the data when it stops (the folder is printed)
//   npm run sandbox -- --port 3901  the address it listens on (127.0.0.1 only)
//
// It is the production build (`server/dist`, as `npm run build` makes it) on its own PostgreSQL cluster, its own
// Redis and its own upload folder, all under a new temporary folder, with the same processes as the self-host
// evidence (scripts/selfhost/lib/instance.mjs). It listens on 127.0.0.1 only, sends nothing out (the egress guard
// records any attempt), and is stopped with Ctrl-C, which deletes everything unless --keep was given.
//
// The made-up data: two people, a community with a channel both are in, and a bot of that community with its token.
// The passwords and the token are made here, at random, and printed once; they are good only in this sandbox.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Instance, REPO } from '../selfhost/lib/instance.mjs';
import { register, makeServer, mutate } from '../multinode/lib/client.mjs';

export function parseArgs(argv) {
  const out = { keep: false, port: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--keep') out.keep = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--port') {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('--port needs a number from 1024 to 65535');
      out.port = n;
      i += 1;
    } else throw new Error(`unknown option ${a}`);
  }
  return out;
}

/** A port that nothing listens on now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Two people, a community with a channel, and a bot with its token, through the product's own API. */
export async function fill(base, { api = { register, makeServer, mutate } } = {}) {
  const ada = await api.register(base, 'ada');
  const bo = await api.register(base, 'bo');
  const { serverId, channelId } = await api.makeServer(base, ada, [bo]);
  const made = await api.mutate(base, 'POST', `/api/v1/bots/${encodeURIComponent(serverId)}/bots`, ada.token,
    { name: 'Sandbox bot', description: 'Made by scripts/sandbox' });
  if (made.status !== 201 || typeof made.body?.token !== 'string') throw new Error(`bot create ${made.status} ${JSON.stringify(made.body)}`);
  return {
    people: [ada, bo].map((p) => ({ username: p.username, password: p.password })),
    serverId, channelId, bot: { id: made.body.bot?._id ?? made.body.bot?.id ?? null, token: made.body.token },
  };
}

export function describe(base, data, { workDir, keep }) {
  return [
    '',
    `Bridge sandbox at ${base}`,
    `  app            ${base}/`,
    `  for developers ${base}/developers`,
    `  API reference  ${base}/api/docs/`,
    '',
    'Made-up sign-ins (good only here):',
    ...data.people.map((p) => `  ${p.username.padEnd(14)} ${p.password}`),
    '',
    `Community ${data.serverId}, channel ${data.channelId}`,
    `Bot token (Authorization: Bot …): ${data.bot.token}`,
    `  curl -H "Authorization: Bot ${data.bot.token}" ${base}/api/v1/bots/me`,
    '',
    keep ? `Ctrl-C stops it; the data stays in ${workDir}` : 'Ctrl-C stops it and deletes everything.',
    '',
  ].join('\n');
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) { console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 12).join('\n')); return 0; }
  if (!fs.existsSync(path.join(REPO, 'server/dist/index.js'))) {
    console.error('No production build: run `npm run build` first (server/dist/index.js is missing).');
    return 1;
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sandbox-'));
  const inst = new Instance({
    name: 'sandbox', workDir,
    appPort: opts.port ?? await freePort(), pgPort: await freePort(), redisPort: await freePort(),
  });
  // Passkeys need a name, not an address: the sandbox is http://localhost:<port> (it still listens on 127.0.0.1 only).
  const shown = `http://localhost:${inst.appPort}`;
  inst.baseEnv = { INSTANCE_URL: shown, WEBAUTHN_RP_ID: 'localhost', ALLOWED_ORIGINS: `${inst.base},${shown}` };
  let stopping = false;
  const stop = async (code) => {
    if (stopping) return;
    stopping = true;
    await inst.stop().catch(() => {});
    await inst.stopRedis().catch(() => {});
    inst.stopPg('fast');
    if (!opts.keep) fs.rmSync(workDir, { recursive: true, force: true });
    process.exit(code);
  };
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));
  try {
    console.log(`Starting a sandbox in ${workDir} …`);
    await inst.startPg({ fresh: true });
    await inst.startRedis();
    await inst.start({ tag: 'sandbox' });
    const data = await fill(inst.base);
    console.log(describe(shown, data, { workDir, keep: opts.keep }));
  } catch (err) {
    console.error(`The sandbox did not start: ${err?.message ?? err}`);
    console.error(`Logs: ${inst.logs}`);
    opts.keep = true;
    await stop(1);
  }
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((code) => { if (code !== null) process.exit(code); }, (err) => { console.error(err?.message ?? err); process.exit(1); });
}
