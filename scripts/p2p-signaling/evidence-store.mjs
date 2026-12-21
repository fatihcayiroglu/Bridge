// scripts/p2p-signaling/evidence-store.mjs
//
// Local, owner-only storage for RAW ICE evidence from ice-capture.js, and the
// sanitized summary that is the only thing the analyzer and reports see.
//
// Rules (fail closed):
//  - the evidence directory is created with mode 0700 and must not be inside a Git
//    work tree, so raw candidate addresses cannot be committed by accident;
//  - every file is 0600; a pre-existing run directory, a symlink or a looser mode is refused;
//  - every record is checked for credentials before it is written: SDP, ICE ufrag or
//    password, raw candidate lines, tokens, cookies, ICE-server credentials;
//  - seal() writes SHA256SUMS (0600) and returns the manifest hash;
//  - summarize() reports types, protocols, address CLASSES, state counts and selected-pair
//    types. It never reports an address or a port.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const FORBIDDEN_KEY = /^(sdp|localdescription|remotedescription|candidate|usernamefragment|ufrag|password|pwd|icepwd|credential|credentials|username|iceservers|token|accesstoken|refreshtoken|authorization|cookie|cookies|set-cookie|secret)$/i;
const FORBIDDEN_TEXT = [
  [/\bv=0\r?\n/, 'SDP'], [/a=ice-(pwd|ufrag)/i, 'ICE credentials'], [/^(a=)?candidate:/i, 'raw candidate line'],
  [/\bufrag\s/i, 'candidate ufrag extension'], [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/, 'JWT'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i, 'authorization value'], [/(^|;\s*)(sid|session|refresh|token)=/i, 'cookie'],
];

export class EvidenceError extends Error {}

/** Throws EvidenceError if the record carries anything credential-like. */
export function assertNoCredentials(record, where = 'record') {
  const visit = (v, at) => {
    if (typeof v === 'string') {
      for (const [re, what] of FORBIDDEN_TEXT) if (re.test(v)) throw new EvidenceError(`${what} in ${at}`);
      return;
    }
    if (Array.isArray(v)) { v.forEach((x, i) => visit(x, `${at}[${i}]`)); return; }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (FORBIDDEN_KEY.test(k)) throw new EvidenceError(`forbidden field "${k}" in ${at}`);
        visit(x, `${at}.${k}`);
      }
    }
  };
  visit(record, where);
}

function insideGitWorkTree(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}
const ownerOnly = (mode, want) => (mode & 0o777) === want;

/** Creates <baseDir>/<runId> (0700). Refuses a Git work tree, an existing run dir or symlinks. */
export function openEvidenceDir(baseDir, runId) {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(String(runId))) throw new EvidenceError('runId must be 6–64 chars [A-Za-z0-9_-]');
  const base = path.resolve(baseDir);
  if (insideGitWorkTree(base)) throw new EvidenceError('raw evidence must not live inside a Git work tree');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(base).isSymbolicLink()) throw new EvidenceError('evidence base is a symlink');
  const dir = path.join(base, runId);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code === 'EEXIST') throw new EvidenceError('run directory already exists'); throw e; }
  fs.chmodSync(dir, 0o700); // independent of the umask
  if (!ownerOnly(fs.statSync(dir).mode, 0o700)) throw new EvidenceError('could not make the run directory 0700');
  return {
    dir,
    append(name, records) {
      if (!/^[a-z0-9][a-z0-9-]{0,62}\.jsonl$/.test(name)) throw new EvidenceError('file name must be <name>.jsonl');
      records.forEach((r, i) => assertNoCredentials(r, `${name}#${i}`)); // nothing is written if any record fails
      const file = path.join(dir, name);
      if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new EvidenceError('evidence file is a symlink');
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        if (records.length) fs.writeSync(fd, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      } finally { fs.closeSync(fd); }
      if (!ownerOnly(fs.statSync(file).mode, 0o600)) throw new EvidenceError('evidence file is not 0600');
      return file;
    },
    seal() { return sealEvidence(dir); },
  };
}

/** Writes SHA256SUMS (0600) over every evidence file and returns its hash. Refuses loose modes. */
export function sealEvidence(dir) {
  if (!ownerOnly(fs.statSync(dir).mode, 0o700)) throw new EvidenceError('run directory is not 0700');
  const files = fs.readdirSync(dir).filter((f) => f !== 'SHA256SUMS').sort();
  const lines = files.map((f) => {
    const p = path.join(dir, f);
    const st = fs.lstatSync(p);
    if (!st.isFile() || !ownerOnly(st.mode, 0o600)) throw new EvidenceError(`${f} is not a 0600 regular file`);
    return `${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}  ${f}`;
  });
  const sums = path.join(dir, 'SHA256SUMS');
  fs.writeFileSync(sums, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(sums, 0o600);
  return { files: files.length, manifestSha256: crypto.createHash('sha256').update(fs.readFileSync(sums)).digest('hex') };
}

/** Address class only; never the address. */
export function addressClass(address) {
  if (typeof address !== 'string' || !address) return 'none';
  if (/\.local$/i.test(address)) return 'mdns';
  const v = net.isIP(address);
  if (v === 4) {
    const [a, b] = address.split('.').map(Number);
    if (a === 127) return 'ipv4-loopback';
    if (a === 169 && b === 254) return 'ipv4-link-local';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'ipv4-private';
    if (a === 100 && b >= 64 && b <= 127) return 'ipv4-cgnat';
    return 'ipv4-public';
  }
  if (v === 6) {
    const x = address.toLowerCase();
    if (x === '::1') return 'ipv6-loopback';
    if (/^fe[89ab]/.test(x)) return 'ipv6-link-local';
    if (/^f[cd]/.test(x)) return 'ipv6-ula';
    return 'ipv6-global';
  }
  return 'other';
}

/** Sanitized summary of raw records (from one or many clients): counts and classes only. */
export function summarize(records) {
  const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const s = { local: {}, remote: {}, localAddressClasses: {}, srflxAddressClasses: {}, relayProtocols: {}, gatheringComplete: 0,
    iceStates: {}, connectionStates: {}, candidateErrors: {}, selectedPairs: {}, selectedPairUnavailable: 0, peerConnections: 0, policies: {},
    localNetworks: {}, localInterfaces: {}, iceRestartsRequested: 0, iceRestartsObserved: 0, selectedPairChanges: 0 };
  const lastIce = new Map(); const netSets = new Map(); const hostFoundations = new Map();
  for (const r of records) {
    if (r.ev === 'pc-created') { s.peerConnections++; inc(s.policies, r.iceTransportPolicy || 'all'); }
    if (r.ev === 'local-candidate') {
      inc(s.local, `${r.type}/${r.protocol}`);
      inc(s.localAddressClasses, `${r.type}:${addressClass(r.address)}`);
      if (r.type === 'srflx') inc(s.srflxAddressClasses, addressClass(r.address));
      // Interfaces: ICE gives each host base address its own foundation, so distinct host
      // foundations per address class count interfaces even when hosts are mDNS names.
      // (Chromium 1.63 exposes network-cost but not network-id; localNetworks fills only
      // where a browser provides network ids.) Only counts are reported, never the values.
      if (r.type === 'host' && r.foundation != null) {
        const cls = addressClass(r.address);
        if (!hostFoundations.has(cls)) hostFoundations.set(cls, new Set());
        hostFoundations.get(cls).add(`${r.protocol}:${r.foundation}`);
      }
      // Distinct network ids per address family, where the browser exposes them.
      if (r.networkId != null) {
        const fam = addressClass(r.address).split('-')[0];
        if (!netSets.has(fam)) netSets.set(fam, new Set());
        netSets.get(fam).add(r.networkId);
      }
    }
    if (r.ev === 'remote-candidate') inc(s.remote, `${r.type}/${r.protocol}`);
    if (r.ev === 'gathering-complete') s.gatheringComplete++;
    if (r.ev === 'ice-state') {
      inc(s.iceStates, r.state);
      const prev = lastIce.get(r.pc);
      if (r.state === 'checking' && (prev === 'disconnected' || prev === 'failed')) s.iceRestartsObserved++;
      lastIce.set(r.pc, r.state);
    }
    if (r.ev === 'ice-restart-requested') s.iceRestartsRequested++;
    if (r.ev === 'selected-pair-change') s.selectedPairChanges++;
    if (r.ev === 'connection-state') inc(s.connectionStates, r.state);
    if (r.ev === 'candidate-error') inc(s.candidateErrors, String(r.errorCode));
    if (r.ev === 'selected-pair') {
      inc(s.selectedPairs, `${r.local && r.local.type}/${r.local && r.local.protocol}->${r.remote && r.remote.type}`);
      if (r.local && r.local.type === 'relay') inc(s.relayProtocols, r.local.relayProtocol || 'unknown');
    }
    if (r.ev === 'selected-pair-unavailable') s.selectedPairUnavailable++;
  }
  for (const [fam, ids] of netSets) s.localNetworks[fam] = ids.size;
  for (const [cls, f] of hostFoundations) s.localInterfaces[cls] = f.size;
  return s;
}

// CLI: node evidence-store.mjs summarize <runEvidenceDir>  → sanitized JSON on stdout
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, dir] = process.argv.slice(2);
  if (cmd !== 'summarize' || !dir) { console.error('usage: evidence-store.mjs summarize <runEvidenceDir>'); process.exit(2); }
  const records = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  console.log(JSON.stringify(summarize(records), null, 2));
}
