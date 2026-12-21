// scripts/p2p-signaling/ice-capture.js
//
// OPT-IN raw ICE diagnostic for a controlled P2P measurement run
// (docs/P2P_SIGNALING_RUNNER_PROCEDURE.md §3). It is DISABLED unless the runner
// defines, in an init script that runs first:
//
//   window.__bridgeP2pDiag = { rawIce: true, runId: '<6–64 chars [A-Za-z0-9_-]>' }
//
// Nothing in the product sets this flag. When enabled, it observes the app's own
// RTCPeerConnections and keeps, in window.__p2pRawIce.records (never in a log):
//   - local and remote candidates as FIELDS: type, protocol, address, port, priority,
//     foundation, component, related address/port, tcpType, server url;
//   - gathering completion and every ICE gathering / ICE / connection state change;
//   - candidate errors (code and server url);
//   - the network id and cost from the candidate line's extensions, where present (Chromium
//     1.63 exposes network-cost but not network-id; interfaces are then counted by the
//     host candidates' foundations, one per base address, also under mDNS);
//   - the selected candidate pair (from getStats) when a connection reaches 'connected',
//     whenever the ICE transport reports a selected-pair change, and on demand via
//     sampleSelectedPairs();
//   - restartIce() calls (retries).
// It NEVER keeps: SDP, the raw candidate line, usernameFragment / ufrag, ICE password,
// ICE server usernames or credentials. The runner drains the records into a local,
// owner-only evidence directory (evidence-store.mjs), outside any Git work tree.
(() => {
  const cfg = window.__bridgeP2pDiag;
  if (!cfg || cfg.rawIce !== true || typeof cfg.runId !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(cfg.runId)) return;
  if (window.__p2pRawIce) return;
  const Orig = window.RTCPeerConnection;
  if (typeof Orig !== 'function') return;

  const raw = window.__p2pRawIce = {
    runId: cfg.runId,
    records: [],
    drain() { return raw.records.splice(0, raw.records.length); },
    async sampleSelectedPairs() { for (const pc of pcs) await samplePair(pc, 'on-demand'); },
  };
  const pcs = [];
  const push = (rec) => raw.records.push({ t: Date.now(), ...rec });
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v, max = 256) => (typeof v === 'string' && v.length <= max ? v : null);

  // network-id / network-cost extensions only; the line is not kept and ufrag is never read.
  const netOf = (line) => {
    const s = String(line || '');
    const id = / network-id (\d{1,6})(?: |$)/.exec(s); const cost = / network-cost (\d{1,6})(?: |$)/.exec(s);
    return { networkId: id ? Number(id[1]) : null, networkCost: cost ? Number(cost[1]) : null };
  };
  // An RTCIceCandidate's fields; the `candidate` line is read only for the network extensions
  // above, and `usernameFragment` is never read.
  const fieldsOf = (c) => ({
    type: str(c.type, 16), protocol: str(c.protocol, 8), address: str(c.address, 128), port: num(c.port),
    priority: num(c.priority), foundation: str(c.foundation, 64), component: str(c.component, 8),
    relatedAddress: str(c.relatedAddress, 128), relatedPort: num(c.relatedPort), tcpType: str(c.tcpType, 16),
    relayProtocol: str(c.relayProtocol, 8), ...netOf(c.candidate),
  });
  // A remote candidate line, parsed into the same fields. Extensions (ufrag, network-id,
  // network-cost, generation) are deliberately dropped.
  const parseLine = (line) => {
    const m = /^(?:a=)?candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ (\S+)(.*)$/.exec(String(line || '').trim());
    if (!m) return { unparsed: true };
    const ext = m[8];
    const raddr = / raddr (\S+)/.exec(ext); const rport = / rport (\d+)/.exec(ext); const tcp = / tcptype (\S+)/.exec(ext);
    return {
      foundation: m[1].slice(0, 64), component: m[2] === '1' ? 'rtp' : m[2] === '2' ? 'rtcp' : m[2],
      protocol: m[3].toLowerCase().slice(0, 8), priority: Number(m[4]), address: m[5].slice(0, 128), port: Number(m[6]),
      type: m[7].slice(0, 16), relatedAddress: raddr ? raddr[1].slice(0, 128) : null, relatedPort: rport ? Number(rport[1]) : null,
      tcpType: tcp ? tcp[1].slice(0, 16) : null, ...netOf(ext),
    };
  };
  const candStat = (s) => s && ({
    type: str(s.candidateType, 16), protocol: str(s.protocol, 8), address: str(s.address || s.ip, 128), port: num(s.port),
    priority: num(s.priority), relayProtocol: str(s.relayProtocol, 8), networkType: str(s.networkType, 16), url: str(s.url, 256),
  });

  async function samplePair(pc, reason) {
    let stats;
    try { stats = await pc.getStats(); } catch { push({ ev: 'selected-pair-unavailable', pc: pc.__p2pId, reason }); return; }
    const all = new Map(); stats.forEach((s) => all.set(s.id, s));
    let pair = null;
    for (const s of all.values()) if (s.type === 'transport' && s.selectedCandidatePairId) pair = all.get(s.selectedCandidatePairId);
    if (!pair) for (const s of all.values()) if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    if (!pair) { push({ ev: 'selected-pair-unavailable', pc: pc.__p2pId, reason }); return; }
    push({
      ev: 'selected-pair', pc: pc.__p2pId, reason, state: str(pair.state, 16), nominated: pair.nominated === true,
      rttMs: num(pair.currentRoundTripTime) === null ? null : pair.currentRoundTripTime * 1000,
      requestsSent: num(pair.requestsSent), responsesReceived: num(pair.responsesReceived),
      local: candStat(all.get(pair.localCandidateId)), remote: candStat(all.get(pair.remoteCandidateId)),
    });
  }

  // Selected-pair changes (e.g. after an ICE restart or a network change), where the browser
  // exposes RTCIceTransport.
  const watched = new WeakSet();
  function watchTransports(pc) {
    let transports = [];
    try {
      transports = [...(pc.getSenders ? pc.getSenders() : []), ...(pc.getReceivers ? pc.getReceivers() : [])]
        .map((x) => x.transport && x.transport.iceTransport).concat(pc.sctp && pc.sctp.transport ? [pc.sctp.transport.iceTransport] : []);
    } catch { return; }
    for (const t of transports) {
      if (!t || watched.has(t) || typeof t.addEventListener !== 'function') continue;
      watched.add(t);
      t.addEventListener('selectedcandidatepairchange', () => { push({ ev: 'selected-pair-change', pc: pc.__p2pId }); samplePair(pc, 'pair-change'); });
    }
  }

  class RawIcePeerConnection extends Orig {
    constructor(config, ...rest) {
      super(config, ...rest);
      const id = pcs.length; pcs.push(this); this.__p2pId = id;
      // Policy only: never the iceServers (usernames and credentials live there).
      push({ ev: 'pc-created', pc: id, iceTransportPolicy: (config && config.iceTransportPolicy) || 'all' });
      this.addEventListener('icecandidate', (e) => {
        if (!e.candidate) { push({ ev: 'gathering-complete', pc: id }); return; }
        push({ ev: 'local-candidate', pc: id, url: str(e.url, 256), ...fieldsOf(e.candidate) });
      });
      this.addEventListener('icecandidateerror', (e) => push({ ev: 'candidate-error', pc: id, errorCode: num(e.errorCode), url: str(e.url, 256) }));
      this.addEventListener('icegatheringstatechange', () => push({ ev: 'gathering-state', pc: id, state: this.iceGatheringState }));
      this.addEventListener('iceconnectionstatechange', () => push({ ev: 'ice-state', pc: id, state: this.iceConnectionState }));
      this.addEventListener('connectionstatechange', () => {
        push({ ev: 'connection-state', pc: id, state: this.connectionState });
        if (this.connectionState === 'connected') { samplePair(this, 'connected'); watchTransports(this); }
      });
    }
    restartIce(...args) {
      push({ ev: 'ice-restart-requested', pc: this.__p2pId });
      return super.restartIce(...args);
    }
    addIceCandidate(candidate, ...rest) {
      if (candidate && typeof candidate === 'object' && candidate.candidate) push({ ev: 'remote-candidate', pc: this.__p2pId, ...parseLine(candidate.candidate) });
      else if (candidate && typeof candidate === 'object' && candidate.candidate === '') push({ ev: 'remote-end-of-candidates', pc: this.__p2pId });
      return super.addIceCandidate(candidate, ...rest);
    }
  }
  window.RTCPeerConnection = RawIcePeerConnection;
  if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = RawIcePeerConnection;
})();
