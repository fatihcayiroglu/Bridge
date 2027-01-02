// Writes page-crdt.json: what the web's (and the server's) page CRDT does, for rust/bridge-net/tests/page_crdt.rs to
// do the same. Deterministic: run it again and the file does not change.
//   node --experimental-transform-types rust/bridge-net/tests/vectors/gen-page-crdt.mjs
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  applyOp, docFromText, encodeDoc, opsToText, textOf, compact,
} from '../../../../client/js/core/workspace/page-crdt.ts';

let seed = 20270101;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (n) => Math.floor(rand() * n);
// Letters of one UTF-16 unit each: the vectors stay whole text when an edit is cut anywhere.
const LETTERS = 'abcçdeğıioöşuüxyzABÇĞİÖŞÜ 日本語\n.,!';
const word = (n) => Array.from({ length: n }, () => LETTERS[pick(LETTERS.length)]).join('');

function edit(text) {
  const at = pick(text.length + 1);
  const cut = rand() < 0.5 ? pick(Math.min(6, text.length - at) + 1) : 0;
  const put = rand() < 0.8 ? word(1 + pick(5)) : '';
  return text.slice(0, at) + put + text.slice(at + cut);
}

const replicas = ['alpha', 'bravo', 'charl'];
const scenarios = [];
for (let s = 0; s < 24; s += 1) {
  const base = s % 3 === 0 ? '' : word(5 + pick(30));
  const docs = replicas.map(() => docFromText(base, 'srvr0'));
  const inbox = replicas.map(() => []);
  const steps = [];
  for (let k = 0; k < 24; k += 1) {
    const who = pick(replicas.length);
    if (inbox[who].length && rand() < 0.45) {
      // Changes of one sender arrive in its order; senders interleave.
      const from = inbox[who].findIndex(() => true);
      const { ops } = inbox[who].splice(from, 1)[0];
      for (const op of ops) applyOp(docs[who], op);
      steps.push({ kind: 'take', at: who, ops, state: encodeDoc(docs[who]) });
      continue;
    }
    const next = edit(textOf(docs[who]));
    const ops = opsToText(docs[who], replicas[who], next);
    for (let other = 0; other < replicas.length; other += 1) if (other !== who) inbox[other].push({ ops });
    steps.push({ kind: 'type', at: who, next, ops, state: encodeDoc(docs[who]) });
  }
  for (let who = 0; who < replicas.length; who += 1) {
    for (const { ops } of inbox[who]) for (const op of ops) applyOp(docs[who], op);
    steps.push({ kind: 'drain', at: who, state: encodeDoc(docs[who]) });
  }
  const texts = docs.map(textOf);
  if (new Set(texts).size !== 1) throw new Error(`scenario ${s} did not converge`);
  scenarios.push({ base, replicas, steps, text: texts[0], compacted: encodeDoc(compact(docs[0])) });
}

const out = fileURLToPath(new URL('./page-crdt.json', import.meta.url));
writeFileSync(out, `${JSON.stringify({ generator: 'gen-page-crdt.mjs', scenarios }, null, 0)}\n`);
console.log(`${scenarios.length} scenarios → ${out}`);
