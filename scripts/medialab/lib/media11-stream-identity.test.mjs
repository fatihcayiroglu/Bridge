import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rates } from './analysis.mjs';
import { hasConfirmedVideo, hasConfirmedFullVideo } from './media11-gates.mjs';

const video = (frames = 100, overrides = {}) => ({
  kind: 'video', mid: '1', ssrc: 22, framesDecoded: frames,
  frameWidth: 640, frameHeight: 480,
  packetsReceived: frames * 3, bytesReceived: frames * 1200,
  ...overrides,
});
const pc = (stream, overrides = {}) => ({
  id: 0, conn: 'connected', inbound: [stream], outbound: [], remoteInbound: [],
  ...overrides,
});
const sample = (t, peer) => ({ t, pcs: [{
  statsSampleStartMs: t - 10, statsSampleEndMs: t - 2,
  ...peer,
}], tracks: [] });
const verdict = (aVideo = {}, bVideo = {}, aPeer = {}, bPeer = {}) => {
  const a = sample(10_000, pc(video(100, aVideo), aPeer));
  const b = sample(12_000, pc(video(112, bVideo), bPeer));
  return rates(a, b);
};
const deny = (rate, reason) => {
  assert.equal(hasConfirmedVideo(rate), false, reason);
  assert.equal(hasConfirmedFullVideo(rate), false, reason);
  assert.deepEqual(rate.confirmedVideoInRes, [], reason);
};

test('a missing, zero, negative, fractional, string or out-of-range SSRC cannot prove an RTP stream survived', () => {
  for (const bad of [undefined, null, 0, -1, 1.25, '22', 4294967296, NaN]) {
    deny(verdict({ssrc:bad}, {ssrc:bad}), `invalid SSRC: ${String(bad)}`);
  }
});

test('a missing or malformed peer identity cannot prove the same RTCPeerConnection was sampled twice', () => {
  for (const bad of [undefined, null, '', ' ', NaN, -1, 2.5, {}]) {
    const opts = {id:bad};
    deny(verdict({}, {}, opts, opts), `invalid peer ID: ${String(bad)}`);
  }
});

test('a previously observed receiver does not prove recovery when its final connection/ICE/DTLS status is unhealthy', () => {
  for (const conn of ['disconnected', 'failed', 'connecting', 'new']) {
    deny(verdict({}, {}, {}, {conn}), `unhealthy connection: ${conn}`);
  }
  for (const ice of ['disconnected', 'failed', 'checking', 'new']) {
    deny(verdict({}, {}, {}, {ice}), `unhealthy ICE: ${ice}`);
  }
  for (const dtlsState of ['failed', 'connecting', 'closed']) {
    deny(verdict({}, {}, {}, {dtlsState}), `unhealthy DTLS: ${dtlsState}`);
  }
});

test('reused SSRC with a changed remote track cannot turn historical counters into new-frame proof', () => {
  deny(verdict({trackIdentifier:'old-track'}, {trackIdentifier:'new-track'}), 'track changed');
  deny(verdict({trackIdentifier:'old-track'}, {}), 'track identity disappeared');
  deny(verdict({}, {trackIdentifier:'new-track'}), 'track identity appeared');
});

test('a changed media transport or codec cannot inherit an old stream frame counter', () => {
  deny(verdict({transportId:'transport-A'}, {transportId:'transport-B'}), 'transport changed');
  deny(verdict({codecId:'codec-A'}, {codecId:'codec-B'}), 'codec changed');
  deny(verdict({transportId:'transport-A'}, {}), 'transport identity disappeared');
  deny(verdict({}, {codecId:'codec-A'}), 'codec identity appeared');
});

test('valid numeric peer zero, stable uint32 SSRC, and stable optional identities still prove fresh video', () => {
  const fields = {trackIdentifier:'remote-track',transportId:'receiver-transport',codecId:'vp8-codec'};
  const r = verdict(fields, fields, {id:0,ice:'connected',dtlsState:'connected'},
    {id:0,ice:'completed',dtlsState:'connected'});
  assert.equal(hasConfirmedVideo(r), true);
  assert.equal(hasConfirmedFullVideo(r), true);
  assert.deepEqual(r.confirmedVideoInRes, ['640x480']);
});

test('legacy optional metadata absence is safe when strong SSRC and peer IDs are present', () => {
  const r = verdict({}, {}, {id:'receiver'}, {id:'receiver'});
  assert.equal(hasConfirmedFullVideo(r), true);
});
