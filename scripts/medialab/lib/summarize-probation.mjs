#!/usr/bin/env node
// Build a MEDIA-11 fingerprint from real, complete per-trial reproducer output.
// Counts alone are not evidence: 6 distinct trials and real C1/C2 probe packets
// are required in EACH of the plain and SRTP experimental arms.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArm(source, expectedSrtp) {
  const lines = source.trim().split(/\r?\n/);
  if (lines.length !== 7) throw new Error(`expected header plus six trial records, got ${lines.length} lines`);
  const parsed = lines.map((line) => JSON.parse(line));
  const [header, ...trials] = parsed;
  if (!header || typeof header.mediasoup !== 'string' || !header.mediasoup ||
      typeof header.workerBin !== 'string' || !header.workerBin.trim() || 'trial' in header) {
    throw new Error('missing reproducer metadata header');
  }
  const trialIds = new Set();
  for (const r of trials) {
    if (!Number.isInteger(r?.trial) || r.trial < 1 || r.trial > 6 || trialIds.has(r.trial)) {
      throw new Error('duplicate or out-of-range experiment trial ID');
    }
    trialIds.add(r.trial);
    if (r.srtp !== expectedSrtp) throw new Error('SRTP mode mismatch in trial record');
    for (const name of ['C1', 'C2']) {
      const c = r[name];
      if (!c || !Number.isInteger(c.probes) || c.probes < 1 ||
          !Number.isInteger(c.beforeC2) || c.beforeC2 < 0 ||
          !Number.isInteger(c.afterC2) || c.afterC2 < 0 ||
          c.beforeC2 + c.afterC2 !== c.probes ||
          !Number.isInteger(c.nonContiguous) || c.nonContiguous < 0 ||
          c.nonContiguous > c.probes - 1) {
        throw new Error(`trial ${r.trial}: missing or inconsistent ${name} packet counters`);
      }
      if (!Number.isInteger(c.preC2NonContiguous) || c.preC2NonContiguous < 0 ||
          !Number.isInteger(c.postC2NonContiguous) || c.postC2NonContiguous < 0 ||
          c.preC2NonContiguous + c.postC2NonContiguous !== c.nonContiguous ||
          c.preC2NonContiguous > Math.max(0, c.beforeC2 - 1) ||
          c.postC2NonContiguous > c.afterC2 - (c.beforeC2 === 0 ? 1 : 0)) {
        throw new Error(`trial ${r.trial}: invalid phase-specific ${name} packet counters`);
      }
    }
    if (r.C1.beforeC2 < 1 || r.C2.beforeC2 !== 0 || r.C2.afterC2 < 1) {
      throw new Error(`trial ${r.trial}: missing before/after timing control observations`);
    }
    if (!Number.isInteger(r.srtpWarn) || r.srtpWarn < 0) {
      throw new Error(`trial ${r.trial}: invalid SRTP warning count`);
    }
  }
  return { trials, header };
}

export function summarizeProbation({ plainJsonl, srtpJsonl, srtpStderr = '', label, expectedWorkerBin }) {
  if (!['baseline', 'candidate'].includes(label)) throw new Error('invalid worker label');
  const plainArm = parseArm(plainJsonl, false);
  const encryptedArm = parseArm(srtpJsonl, true);
  if (plainArm.header.mediasoup !== encryptedArm.header.mediasoup ||
      plainArm.header.workerBin !== encryptedArm.header.workerBin) {
    throw new Error('plain and SRTP arms use inconsistent mediasoup/worker metadata');
  }
  if (expectedWorkerBin !== undefined && (!expectedWorkerBin || plainArm.header.workerBin !== expectedWorkerBin)) {
    throw new Error('probation trace worker does not match the requested worker binary');
  }
  const plain = plainArm.trials;
  const encrypted = encryptedArm.trials;
  const all = [...plain, ...encrypted];
  return {
    label,
    trials: all.length,
    plainTrials: plain.length,
    srtpTrials: encrypted.length,
    sharedCounterTrials: all.filter((r) => r.C1.afterC2 > 0 && r.C1.postC2NonContiguous > 0).length,
    plainRefusedTrials: plain.filter((r) => r.C1.afterC2 === 0).length,
    srtpRefusedTrials: encrypted.filter((r) => r.C1.afterC2 === 0).length,
    indexTooOldWarnings: Math.max(
      encrypted.reduce((total, trial) => total + trial.srtpWarn, 0),
      (srtpStderr.match(/index too old/gi) ?? []).length,
    ),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , out, label, expectedWorkerBin] = process.argv;
    if (!out || !['baseline', 'candidate'].includes(label) || !expectedWorkerBin) throw new Error('usage: summarize-probation.mjs OUT baseline|candidate EXPECTED_WORKER_BIN');
    console.log(JSON.stringify(summarizeProbation({
      label, expectedWorkerBin,
      plainJsonl: readFileSync(join(out, `repro-${label}-srtp0.jsonl`), 'utf8'),
      srtpJsonl: readFileSync(join(out, `repro-${label}-srtp1.jsonl`), 'utf8'),
      srtpStderr: readFileSync(join(out, `repro-${label}-srtp1.err`), 'utf8'),
    })));
  } catch (error) {
    console.error(`BLOCKED: ${error.message}`);
    process.exitCode = 2;
  }
}
