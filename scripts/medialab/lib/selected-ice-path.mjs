// MEDIA-11: derive the receiver's observed ICE candidate pair from the *actual*
// Chromium __mlSample() trace. A sampled path is diagnostic evidence, not proof
// that packets were received, decoded, or acknowledged.
import fs from 'node:fs';
import { validBrowserSampleInterval, validPeerStatsInterval } from './browser-trace.mjs';

const MAX_TRACE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SAMPLE_GAP_MS = 5000;
const MAX_VIDEO_GETSTATS_DURATION_MS = 2000;
const ipv4 = value => typeof value === 'string'
  && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)
  && value.split('.').every(n => Number(n) >= 0 && Number(n) <= 255);
const port = n => Number.isInteger(n) && n >= 1 && n <= 65535;

export function deriveSelectedIcePath(trace, {client = 'B', clientIp, fromMs, toMs,
  pcId, maxSampleGapMs = DEFAULT_MAX_SAMPLE_GAP_MS} = {}) {
  if (typeof trace !== 'string' || !trace.trim() || Buffer.byteLength(trace) > MAX_TRACE_BYTES) {
    throw new Error('missing or oversized browser trace');
  }
  if (client !== 'B') throw new Error('only B receiver trace can establish B-side selected path');
  if (!ipv4(clientIp)) throw new Error('receiver client IP must be valid IPv4');
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    throw new Error('valid browser trace time window required');
  }
  if (!Number.isInteger(maxSampleGapMs) || maxSampleGapMs < 1 || maxSampleGapMs > 60_000) {
    throw new Error('invalid browser sample gap');
  }
  if (pcId !== undefined && (typeof pcId !== 'string' && typeof pcId !== 'number')) {
    throw new Error('invalid peer connection id');
  }
  const samples = [];
  let missing = 0;
  const lines = trace.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { throw new Error(`invalid JSONL trace line ${index + 1}`); }
    if (!rec || typeof rec !== 'object') throw new Error(`invalid JSONL trace line ${index + 1}`);
    if (rec.client !== client) continue;
    if (rec.ev === 'sample-error') {
      // The operation may begin inside the evidence interval and finish after
      // it; checking only the completion time silently hides that failure.
      const start = Number.isSafeInteger(rec.tNodeStart) ? rec.tNodeStart : rec.tNode;
      if (Number.isSafeInteger(start) && Number.isSafeInteger(rec.tNode)
          && start <= toMs && rec.tNode >= fromMs) {
        throw new Error('receiver browser sample failed inside evidence interval');
      }
      continue;
    }
    if (rec.ev !== 'sample') continue;
    // Validate the real browser measurement time against both host clock
    // bounds before checking the requested capture window. A stale sample
    // must not be relabeled by a later Node timestamp.
    if (!validBrowserSampleInterval(rec)) {
      throw new Error('browser measurement timestamp outside collection time bounds or missing');
    }
    if (!rec.s || !Array.isArray(rec.s.pcs)) throw new Error('receiver browser sample has no peer connection stats');
    // The browser sampler keeps going when a PC's getStats rejects, so the
    // batch can finish *after* the evidence interval while the failed video
    // measurement occurred *inside* it. Checking only rec.s.t would silently
    // hide this hole between two healthy video samples and yield false proof.
    // With no explicit PC selected, any active failed PC might be the video
    // receiver; never infer otherwise from the remaining successful PCs.
    const failed = rec.s.pcs.filter(pc => pc && pc.conn !== 'closed' && pc.statsError
      && (pcId === undefined || String(pc.id) === String(pcId)));
    for (const pc of failed) {
      const hostOverlaps = rec.tNodeStart <= toMs && rec.tNode >= fromMs;
      if (!Number.isSafeInteger(pc.statsSampleStartMs) || !Number.isSafeInteger(pc.statsSampleEndMs)) {
        if (hostOverlaps) throw new Error('failed receiver getStats without per-connection timestamps; recapture trace');
        continue;
      }
      if (!validPeerStatsInterval(rec, pc)) {
        throw new Error('failed receiver getStats has invalid per-connection timestamps');
      }
      if (pc.statsSampleStartMs <= toMs && pc.statsSampleEndMs >= fromMs) {
        throw new Error('receiver getStats failed during selected ICE evidence interval');
      }
    }
    const video = rec.s.pcs.filter(pc => pc && Array.isArray(pc.inbound)
      && pc.inbound.some(r => r?.kind === 'video')
      && (pcId === undefined || String(pc.id) === String(pcId)));
    // The batch clock may be AFTER the capture window even though the video
    // peer's stats were collected inside it. Do not filter using rec.s.t.
    if (video.length === 0) {
      if (rec.s.t >= fromMs && rec.s.t <= toMs) missing++;
      continue;
    }
    if (video.length > 1) throw new Error('multiple video receiver connections: select --trace-pc-id');
    const pc = video[0];
    if (!validPeerStatsInterval(rec, pc)) {
      throw new Error('per-connection getStats timestamps missing or outside browser collection bounds; recapture trace');
    }
    if (pc.statsSampleEndMs - pc.statsSampleStartMs > MAX_VIDEO_GETSTATS_DURATION_MS) {
      throw new Error('video getStats sample duration too slow for an instantaneous ICE-path observation');
    }
    const videoSampleMs = pc.statsSampleEndMs;
    if (videoSampleMs < fromMs || videoSampleMs > toMs) continue;
    // A peer connection can own several DTLS/ICE transports (non-BUNDLE or
    // partial BUNDLE). Using the legacy pc.pair field picks whichever transport
    // getStats happened to enumerate last, potentially an *audio* transport.
    if (!Array.isArray(pc.transports) || !pc.transports.length) {
      throw new Error('video transport binding absent from browser trace; recapture with current sampler');
    }
    const videoRows = pc.inbound.filter(r => r?.kind === 'video');
    const ids = new Set(videoRows.map(r => r.transportId));
    if (ids.size !== 1) throw new Error('multiple video receiver transports; cannot select one ICE route');
    const transportId = [...ids][0];
    if (typeof transportId !== 'string' || !transportId) {
      throw new Error('video receiver transportId missing; cannot bind video to ICE');
    }
    const matches = pc.transports.filter(t => t && t.id === transportId);
    if (matches.length !== 1) throw new Error('video transportId does not identify exactly one ICE transport');
    const transport = matches[0];
    const pair = transport.pair, local = pair?.local, remote = pair?.remote;
    if (pc.ice !== 'connected' && pc.ice !== 'completed') throw new Error('receiver ICE not connected');
    if (pc.conn !== 'connected' || (transport.iceState !== 'connected' && transport.iceState !== 'completed')
        || transport.dtlsState !== 'connected' || pair?.state !== 'succeeded') {
      throw new Error('receiver video transport/selected ICE pair not connected');
    }
    if (typeof transport.selectedCandidatePairId !== 'string' || !transport.selectedCandidatePairId) {
      throw new Error('video transport selected candidate pair ID missing');
    }
    if (local?.type !== 'host' || local?.protocol?.toLowerCase() !== 'udp'
      || remote?.protocol?.toLowerCase() !== 'udp'
      || local.address !== clientIp || !ipv4(remote.address)
      || !port(local.port) || !port(remote.port)) {
      throw new Error('selected ICE route not an unambiguous direct B-side IPv4/UDP path; verify TURN/NAT separately');
    }
    if (!Number.isInteger(transport.selectedCandidatePairChanges) || transport.selectedCandidatePairChanges < 0) {
      throw new Error('selectedCandidatePairChanges unavailable: ICE restart cannot be ruled out');
    }
    samples.push({t: videoSampleMs, id: String(pc.id), changes: transport.selectedCandidatePairChanges,
      transportId, pairId: transport.selectedCandidatePairId,
      path: `${remote.address}:${remote.port}>${clientIp}:${local.port}`,
      selectedFlow: {remoteIp: remote.address, remotePort: remote.port, clientPort: local.port}});
  }
  if (missing) throw new Error(`receiver video/ICE stats missing in ${missing} browser samples`);
  if (samples.length < 2) throw new Error('not enough receiver ICE samples (need at least two)');
  samples.sort((a, b) => a.t - b.t);
  if (samples[0].t - fromMs > maxSampleGapMs || toMs - samples.at(-1).t > maxSampleGapMs) {
    throw new Error('selected ICE sample coverage missing at capture boundary');
  }
  const first = samples[0];
  for (let i = 1; i < samples.length; i++) {
    const sample = samples[i];
    if (sample.t === samples[i - 1].t) throw new Error('duplicate browser sample timestamp: independent measurements required');
    if (sample.t - samples[i - 1].t > maxSampleGapMs) throw new Error('selected ICE sample gap too large');
    if (sample.transportId !== first.transportId) {
      throw new Error('selected video transport identity changed during interval');
    }
    if (sample.pairId !== first.pairId) {
      throw new Error('selected candidate pair identity changed during interval');
    }
    if (sample.path !== first.path || sample.id !== first.id || sample.changes !== first.changes) {
      throw new Error('selected ICE route, connection identity, or pair change counter changed during interval');
    }
  }
  return {
    selectedFlow: first.selectedFlow,
    evidence: {
      source: 'sampled Chromium getStats; not continuous packet/route proof',
      client, clientIp, pcId: first.id, transportId: first.transportId,
      selectedCandidatePairId: first.pairId, fromMs, toMs,
      firstSampleMs: first.t, lastSampleMs: samples.at(-1).t,
      selectedCandidatePairChanges: first.changes, sampleCount: samples.length,
      timestampSource: 'video peer getStats completion', maxVideoGetStatsDurationMs: MAX_VIDEO_GETSTATS_DURATION_MS,
      maxSampleGapMs,
    },
  };
}

export function deriveSelectedIcePathFromFile(file, opts) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TRACE_BYTES) {
    throw new Error('missing or oversized browser trace file');
  }
  return deriveSelectedIcePath(fs.readFileSync(file, 'utf8'), opts);
}
