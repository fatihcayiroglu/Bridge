// scripts/medialab/lib/analysis.mjs
//
// Pure functions turning browser samples / timelines into measurements.
// Everything here is derived from what the receiving browser DECODED
// (tone frequency, identity colour, frame counters) or what its own
// getStats() reported — never from signaling "success" events.

export const TONE_TOLERANCE_HZ = 15;
export const TONE_MIN_SNR_DB = 20;

// Identity colours of fixtures.py converted to RGB (BT.601 full range).
const YUV = [[82, 90, 240], [145, 54, 34], [41, 240, 110], [210, 16, 146], [107, 202, 222], [170, 166, 16], [120, 200, 60], [160, 60, 200]];
export const IDENTITY_RGB = YUV.map(([y, u, v]) => {
  const c = (x) => Math.max(0, Math.min(255, Math.round(x)));
  return [c(y + 1.402 * (v - 128)), c(y - 0.344136 * (u - 128) - 0.714136 * (v - 128)), c(y + 1.772 * (u - 128))];
});

export const toneHz = (index) => 440 + 220 * index;

export function colourIndex(rgb) {
  if (!rgb) return null;
  let best = null; let bestD = Infinity;
  IDENTITY_RGB.forEach((ref, i) => {
    const d = Math.hypot(rgb[0] - ref[0], rgb[1] - ref[1], rgb[2] - ref[2]);
    if (d < bestD) { bestD = d; best = i; }
  });
  return bestD < 90 ? best : null;
}

/** Senders (client indexes) whose tone the receiver decodes right now. */
export function audibleSenders(sample, candidates) {
  const heard = [];
  for (const tr of sample.tracks.filter((t) => t.kind === 'audio')) {
    if ((tr.snrDb ?? 0) < TONE_MIN_SNR_DB) continue;
    const who = candidates.find((i) => Math.abs(tr.freq - toneHz(i)) <= TONE_TOLERANCE_HZ);
    if (who !== undefined) heard.push(who);
  }
  return heard;
}

export function visibleSenders(sample) {
  return sample.tracks.filter((t) => t.kind === 'video' && t.rgb).map((t) => colourIndex(t.rgb)).filter((i) => i !== null);
}

export function sum(list, key) { return list.reduce((a, x) => a + (Number(x[key]) || 0), 0); }

/** Flatten one sample into per-direction RTP totals + the selected path. */
export function rtp(sample) {
  const live = sample.pcs.filter((p) => p.conn !== 'closed');
  const out = live.flatMap((p) => p.outbound);
  // mediasoup-client's bandwidth "probator" receiver (mid 'probator') carries
  // only padding; it is not media and never decodes a frame.
  const inb = live.flatMap((p) => p.inbound).filter((x) => x.mid !== 'probator');
  const rin = live.flatMap((p) => p.remoteInbound);
  const pairs = live.filter((p) => p.pair).map((p) => ({ pc: p.id, dtls: p.dtlsState, ice: p.iceState, ...p.pair }));
  const k = (list, kind) => list.filter((x) => x.kind === kind);
  return {
    pcs: live.length,
    pairs,
    audioOut: { packets: sum(k(out, 'audio'), 'packetsSent'), bytes: sum(k(out, 'audio'), 'bytesSent'), streams: k(out, 'audio').length },
    videoOut: {
      packets: sum(k(out, 'video'), 'packetsSent'), bytes: sum(k(out, 'video'), 'bytesSent'), streams: k(out, 'video').length,
      layers: k(out, 'video').map((o) => ({ rid: o.rid, w: o.frameWidth, h: o.frameHeight, fps: o.framesPerSecond, active: o.active, limit: o.qualityLimitationReason, nack: o.nackCount, pli: o.pliCount, rtx: o.retransmittedPacketsSent, target: o.targetBitrate })),
    },
    audioIn: {
      packets: sum(k(inb, 'audio'), 'packetsReceived'), lost: sum(k(inb, 'audio'), 'packetsLost'), bytes: sum(k(inb, 'audio'), 'bytesReceived'),
      streams: k(inb, 'audio').length,
      concealed: sum(k(inb, 'audio'), 'concealedSamples'), samples: sum(k(inb, 'audio'), 'totalSamplesReceived'),
      fec: sum(k(inb, 'audio'), 'fecPacketsReceived'), jbDelay: sum(k(inb, 'audio'), 'jitterBufferDelay'), jbEmitted: sum(k(inb, 'audio'), 'jitterBufferEmittedCount'),
      jitterMax: Math.max(0, ...k(inb, 'audio').map((x) => x.jitter || 0)),
    },
    videoIn: {
      packets: sum(k(inb, 'video'), 'packetsReceived'), lost: sum(k(inb, 'video'), 'packetsLost'), bytes: sum(k(inb, 'video'), 'bytesReceived'),
      streams: k(inb, 'video').length, frames: sum(k(inb, 'video'), 'framesDecoded'), dropped: sum(k(inb, 'video'), 'framesDropped'),
      freezes: sum(k(inb, 'video'), 'freezeCount'), freezeS: sum(k(inb, 'video'), 'totalFreezesDuration'), nack: sum(k(inb, 'video'), 'nackCount'),
      pli: sum(k(inb, 'video'), 'pliCount'), fir: sum(k(inb, 'video'), 'firCount'), keyframes: sum(k(inb, 'video'), 'keyFramesDecoded'),
      res: k(inb, 'video').map((x) => `${x.frameWidth ?? 0}x${x.frameHeight ?? 0}@${Math.round(x.framesPerSecond ?? 0)}`),
    },
    senderView: { lost: sum(rin, 'packetsLost'), fractionLostMax: Math.max(0, ...rin.map((r) => r.fractionLost || 0)), rttMax: Math.max(0, ...rin.map((r) => r.roundTripTime || 0)) },
  };
}

/** Rates between two samples (kbit/s, loss %, concealment %). */
export function rates(a, b) {
  // Difference only counters present in both samples. A transport or RTP stream
  // created inside the window counts from zero. One that ends inside it is
  // dropped: its final counters are unknown.
  // Summing across it would go negative, both when a session is re-established
  // mid-window and when one consumer is replaced by another (new SSRC) on a
  // transport that lives on.
  const liveB = new Map(b.pcs.filter((p) => p.conn !== 'closed').map((p) => [p.id, p]));
  const streamKey = (x) => `${x.kind}:${x.ssrc}:${x.mid ?? ''}`;
  const alsoIn = (list, later) => {
    const keys = new Set((later ?? []).map(streamKey));
    return (list ?? []).filter((x) => keys.has(streamKey(x)));
  };
  const aShared = a.pcs.filter((p) => liveB.has(p.id)).map((p) => {
    const q = liveB.get(p.id);
    return { ...p, outbound: alsoIn(p.outbound, q.outbound), inbound: alsoIn(p.inbound, q.inbound), remoteInbound: alsoIn(p.remoteInbound, q.remoteInbound) };
  });
  const ra = rtp({ ...a, pcs: aShared }); const rb = rtp(b);
  const dt = (b.t - a.t) / 1000;
  // MEDIA-11 recovery needs *newly decoded* frames, not a cumulative counter
  // from a newly discovered/replaced consumer. The older aggregate metrics
  // deliberately count a new stream from zero for diagnostic continuity;
  // those metrics are not reliable proof of liveness or full resolution.
  const confirmedVideo = [];
  // The batch's top-level `t` can be delayed by unrelated RTCPeerConnections:
  // __mlSample() obtains every PC's getStats sequentially. MEDIA-11 liveness
  // proof must use *this receiver's* measured interval and must fail closed
  // when getStats failed, when measurements overlap, or when they are stale.
  // The legacy aggregate diagnostic rates above continue using batch time.
  const liveA = a.pcs.filter((p) => p.conn !== 'closed');
  const livePeersB = b.pcs.filter((p) => p.conn !== 'closed');
  // Browser instrumentation uses numeric peer IDs (starting at zero). The
  // string IDs in older offline test fixtures are also supported. A missing,
  // NaN or object ID must not match the same synthetic key twice and appear
  // to prove continuity of a receiver that was never identified.
  const validPeerId = (id) =>
    (Number.isSafeInteger(id) && id >= 0) ||
    (typeof id === 'string' && id.trim().length > 0);
  const uniquePeers = (list) => list.every((p) => validPeerId(p.id)) &&
    new Set(list.map((p) => p.id)).size === list.length;
  const validSsrc = (ssrc) => Number.isSafeInteger(ssrc) && ssrc > 0 && ssrc <= 0xffffffff;
  // getStats optional IDs are only evidence if they are stable when present.
  // A replaced track/codec/transport can reuse the old SSRC and RTP mid.
  const sameOptionalId = (before, after, field) => {
    const oldValue = before[field], newValue = after[field];
    if (oldValue == null && newValue == null) return true;
    return typeof oldValue === 'string' && oldValue.trim().length > 0 && oldValue === newValue;
  };
  const validVideoIdentity = (before, after) => validSsrc(before.ssrc) &&
    validSsrc(after.ssrc) &&
    ['mid', 'transportId', 'trackIdentifier', 'codecId']
      .every((field) => sameOptionalId(before, after, field));
  const failedStats = [...liveA, ...livePeersB].some((p) => p.statsError);
  const validPeerTiming = (sample, peer) =>
    Number.isSafeInteger(sample.t) &&
    Number.isSafeInteger(peer.statsSampleStartMs) &&
    Number.isSafeInteger(peer.statsSampleEndMs) &&
    peer.statsSampleStartMs <= peer.statsSampleEndMs &&
    peer.statsSampleEndMs <= sample.t &&
    sample.t - peer.statsSampleEndMs <= 5000 &&
    peer.statsSampleEndMs - peer.statsSampleStartMs <= 2000;
  if (Number.isFinite(dt) && dt > 0 && uniquePeers(liveA) &&
      uniquePeers(livePeersB) && !failedStats) {
    for (const earlier of liveA) {
      const later = liveB.get(earlier.id);
      if (!later || !validPeerTiming(a, earlier) || !validPeerTiming(b, later)) continue;
      // Decoded counters from a failed/disconnected receiver are not proof of
      // a usable video path. The first observation may precede reconnection,
      // but the later observation must describe a healthy connection.
      if (later.conn !== 'connected' ||
          (later.ice != null && !['connected', 'completed'].includes(later.ice)) ||
          (later.dtlsState != null && later.dtlsState !== 'connected')) continue;
      if (later.statsSampleStartMs <= earlier.statsSampleEndMs) continue;
      const videoDt = (later.statsSampleEndMs - earlier.statsSampleEndMs) / 1000;
      // MEDIA-11 polls roughly once per second. A larger gap cannot prove
      // video is flowing *now* (it may have decoded frames long before clear).
      if (videoDt <= 0 || videoDt > 5) continue;
      const oldVideos = (earlier.inbound ?? []).filter((s) => s.kind === 'video' && s.mid !== 'probator');
      const laterVideos = (later.inbound ?? []).filter((s) => s.kind === 'video' && s.mid !== 'probator');
      const before = new Map(oldVideos.map((s) => [streamKey(s), s]));
      const beforeKeys = oldVideos.map(streamKey);
      const afterKeys = laterVideos.map(streamKey);
      for (const stream of laterVideos) {
        const key = streamKey(stream);
        if (beforeKeys.filter((v) => v === key).length !== 1 ||
            afterKeys.filter((v) => v === key).length !== 1) continue;
        const prior = before.get(key);
        if (!prior || !validVideoIdentity(prior, stream)) continue;
        const oldFrames = prior.framesDecoded;
        const newFrames = stream.framesDecoded;
        if (!Number.isSafeInteger(oldFrames) || oldFrames < 0 ||
            !Number.isSafeInteger(newFrames) || newFrames <= oldFrames) continue;
        const fps = (newFrames - oldFrames) / videoDt;
        // The reported dimensions describe the latest decoded frame, not
        // each frame in the interval. During a simulcast up/downscale, the
        // cumulative frame delta might be almost entirely at the old size.
        // Preserve the decoded-frame rate for diagnostics, but only attribute
        // it to a resolution when both endpoints report the same valid size.
        // The next stable interval may then establish full-resolution recovery.
        const stableResolution = Number.isSafeInteger(prior.frameWidth) && prior.frameWidth > 0 &&
          Number.isSafeInteger(prior.frameHeight) && prior.frameHeight > 0 &&
          prior.frameWidth === stream.frameWidth && prior.frameHeight === stream.frameHeight;
        confirmedVideo.push({ fps,
          width: stableResolution ? stream.frameWidth : null,
          height: stableResolution ? stream.frameHeight : null });
      }
    }
  }
  const confirmedVideoFps = Math.round(confirmedVideo.reduce((n, stream) => n + stream.fps, 0) * 10) / 10;
  // Report a resolution only for an individual stream decoding at >= 1 fps;
  // otherwise a stopped 640x480 layer could falsely prove full recovery.
  const confirmedVideoInRes = [...new Set(confirmedVideo.filter((stream) =>
    stream.fps >= 1 && Number.isSafeInteger(stream.width) && stream.width > 0 &&
    Number.isSafeInteger(stream.height) && stream.height > 0)
    .map((stream) => `${stream.width}x${stream.height}`))];
  const kbps = (x, y) => Math.round(((y - x) * 8) / dt / 100) / 10;
  const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);
  const aRecv = rb.audioIn.packets - ra.audioIn.packets;
  const aLost = rb.audioIn.lost - ra.audioIn.lost;
  const vRecv = rb.videoIn.packets - ra.videoIn.packets;
  const vLost = rb.videoIn.lost - ra.videoIn.lost;
  const jbD = rb.audioIn.jbDelay - ra.audioIn.jbDelay;
  const jbE = rb.audioIn.jbEmitted - ra.audioIn.jbEmitted;
  return {
    seconds: Math.round(dt * 10) / 10,
    audioOutKbps: kbps(ra.audioOut.bytes, rb.audioOut.bytes),
    audioInKbps: kbps(ra.audioIn.bytes, rb.audioIn.bytes),
    videoOutKbps: kbps(ra.videoOut.bytes, rb.videoOut.bytes),
    videoInKbps: kbps(ra.videoIn.bytes, rb.videoIn.bytes),
    audioInPps: Math.round(aRecv / dt),
    audioLossPct: pct(aLost, aRecv + aLost),
    videoLossPct: pct(vLost, vRecv + vLost),
    concealedPct: pct(rb.audioIn.concealed - ra.audioIn.concealed, rb.audioIn.samples - ra.audioIn.samples),
    jitterBufferMs: jbE > 0 ? Math.round((jbD / jbE) * 1000) : null,
    videoFps: Math.round(((rb.videoIn.frames - ra.videoIn.frames) / dt) * 10) / 10,
    confirmedVideoFps,
    confirmedVideoInRes,
    freezes: rb.videoIn.freezes - ra.videoIn.freezes,
    nack: rb.videoIn.nack - ra.videoIn.nack,
    pli: rb.videoIn.pli - ra.videoIn.pli,
    fecPackets: rb.audioIn.fec - ra.audioIn.fec,
    rttMs: Math.round(Math.max(0, ...rb.pairs.map((p) => p.rtt || 0)) * 1000),
    availableOutKbps: Math.round(Math.max(0, ...rb.pairs.map((p) => p.availableOutgoingBitrate || 0)) / 1000),
    videoInRes: rb.videoIn.res,
    videoOutLayers: rb.videoOut.layers,
  };
}

/**
 * Continuity of one sender's tone at a receiver over a timeline window:
 * total audible fraction, the longest gap, and gap intervals (ms).
 */
export function toneContinuity(timeline, senderIndex, { from = 0, to = Infinity } = {}) {
  const f = toneHz(senderIndex);
  const pts = timeline.filter((e) => e.t >= from && e.t <= to);
  if (!pts.length) return { samples: 0, audiblePct: 0, longestGapMs: null, gaps: [] };
  let audible = 0; let gapStart = null; const gaps = [];
  for (const e of pts) {
    const on = e.tones.some(([freq, snr]) => Math.abs(freq - f) <= TONE_TOLERANCE_HZ && snr >= TONE_MIN_SNR_DB);
    if (on) {
      audible++;
      if (gapStart !== null) { gaps.push([gapStart, e.t]); gapStart = null; }
    } else if (gapStart === null) gapStart = e.t;
  }
  if (gapStart !== null) gaps.push([gapStart, pts[pts.length - 1].t]);
  const longest = gaps.reduce((m, [a, b]) => Math.max(m, b - a), 0);
  return { samples: pts.length, audiblePct: Math.round((audible / pts.length) * 1000) / 10, longestGapMs: longest, gaps: gaps.map(([a, b]) => ({ at: a, ms: b - a })) };
}

/** First time (>= after) the sender's tone is audible at the receiver. */
export function firstAudible(timeline, senderIndex, after = 0) {
  const f = toneHz(senderIndex);
  const hit = timeline.find((e) => e.t >= after && e.tones.some(([freq, snr]) => Math.abs(freq - f) <= TONE_TOLERANCE_HZ && snr >= TONE_MIN_SNR_DB));
  return hit ? hit.t : null;
}

/** Last time (<= before) the sender's tone was audible. */
export function lastAudible(timeline, senderIndex, before = Infinity) {
  const f = toneHz(senderIndex);
  let last = null;
  for (const e of timeline) {
    if (e.t > before) break;
    if (e.tones.some(([freq, snr]) => Math.abs(freq - f) <= TONE_TOLERANCE_HZ && snr >= TONE_MIN_SNR_DB)) last = e.t;
  }
  return last;
}

export function firstVisible(timeline, senderIndex, after = 0) {
  const hit = timeline.find((e) => e.t >= after && e.colours.some(([rgb]) => colourIndex(rgb) === senderIndex));
  return hit ? hit.t : null;
}

export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))];
}

/** ICE / connection transition timestamps from the page's event log. */
export function connectTimes(events, since) {
  const ev = events.filter((e) => e.t >= since);
  const created = ev.filter((e) => e.ev === 'created');
  const connected = ev.filter((e) => e.ev === 'conn' && e.state === 'connected');
  const iceConnected = ev.filter((e) => e.ev === 'ice' && (e.state === 'connected' || e.state === 'completed'));
  return {
    pcsCreated: created.length,
    firstPcCreatedMs: created.length ? created[0].t - since : null,
    firstIceConnectedMs: iceConnected.length ? iceConnected[0].t - since : null,
    firstDtlsConnectedMs: connected.length ? connected[0].t - since : null,
    lastDtlsConnectedMs: connected.length ? connected[connected.length - 1].t - since : null,
    cfg: created.map((e) => e.cfg),
  };
}
