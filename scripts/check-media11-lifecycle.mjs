// scripts/check-media11-lifecycle.mjs
//
// MEDIA-11 evidence analysis (no lab required): correlates, per congestion
// cycle, the browser's peer-connection set with the SFU's transport/consumer
// lifecycle and probation events, all on one clock. Answers: during a slow
// recovery, was the receiver's transport recreated, and when did probation
// actually flow on which transport?
//
// Usage: node scripts/check-media11-lifecycle.mjs ARM_DIR [CYCLE ...]
//   ARM_DIR: a traced media11 lab output directory (see check-media11-timeline.mjs).
//   CYCLE:   optional cycle numbers to restrict the output to.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const arm = process.argv[2];
if (!arm) {
  console.error('usage: node scripts/check-media11-lifecycle.mjs ARM_DIR [CYCLE ...]');
  process.exit(2);
}
const only = process.argv.slice(3).map(Number);

const read = (file) => readFileSync(join(arm, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const browser = read('browser.jsonl');
const sfu = readdirSync(arm)
  .filter((name) => /^sfu\.\d+\.jsonl$/.test(name))
  .flatMap(read)
  .sort((a, b) => a.t - b.t);

const ms = (row) => row.t;
const clears = browser.filter((row) => row.phase === 'clear');
for (const clear of clears) {
  if (only.length && !only.includes(clear.cycle)) continue;
  const span = 20000;
  const from = clear.t0;
  const to = clear.t0 + span;
  console.log(`=== cycle ${clear.cycle} clear@${clear.t0} (+0..${span}ms) ===`);
  const pcsAt = (sample, who) => sample[who].pcs.map((pc) => `${pc.id}:${pc.conn}`).join(' ');
  console.log(`  before: A[${pcsAt(clear.before, 'A')}] B[${pcsAt(clear.before, 'B')}]`);
  const pcEvents = [];
  for (const row of browser) {
    if (row.phase !== 'recovery' || row.cycle !== clear.cycle) continue;
    for (const who of ['A', 'B']) {
      const now = row.after[who].pcs.map((pc) => `${pc.id}:${pc.conn}`).join(' ');
      const before = row.before[who].pcs.map((pc) => `${pc.id}:${pc.conn}`).join(' ');
      if (now !== before) pcEvents.push(`+${row.elapsedMs}ms ${who} [${before}] -> [${now}]`);
    }
  }
  for (const e of pcEvents) console.log(`  pcChange: ${e}`);
  for (const row of sfu) {
    if (ms(row) < from - 30000 || ms(row) > to) continue;
    const rel = ms(row) - from;
    if (row.ev === 'transport:open') console.log(`  sfu +${rel}ms transport:open ${row.id}`);
    else if (row.ev === 'transport:close') console.log(`  sfu +${rel}ms transport:close ${row.id}`);
    else if (row.ev === 'consumer:open') console.log(`  sfu +${rel}ms consumer:open ${row.id} kind=${row.kind} transport=${row.transport} producer=${row.producerId}`);
    else if (row.ev === 'consumer:close') console.log(`  sfu +${rel}ms consumer:close ${row.id}`);
    else if (row.ev === 'producer:open') console.log(`  sfu +${rel}ms producer:open ${row.id} kind=${row.kind} transport=${row.transport}`);
    else if (row.ev === 'producer:close') console.log(`  sfu +${rel}ms producer:close ${row.id}`);
    else if (row.ev === 'probation') console.log(`  sfu +${rel}ms probation ${row.id} dir=${row.direction}`);
  }
}
