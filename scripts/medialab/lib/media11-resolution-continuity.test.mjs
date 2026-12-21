// MEDIA-11: cumulative decoded-frame deltas across an adaptive resolution
// transition cannot prove that those frames were decoded at the final size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rates } from './analysis.mjs';
import { hasConfirmedVideo, hasConfirmedFullVideo } from './media11-gates.mjs';

const video = (framesDecoded, frameWidth, frameHeight) => ({
  kind: 'video', ssrc: 4321, mid: 'v', transportId: 't0', codecId: 'codec0',
  framesDecoded, frameWidth, frameHeight,
  packetsReceived: framesDecoded * 3, bytesReceived: framesDecoded * 900,
});
const sample = (t, frames, w, h) => ({
  t, pcs: [{
    id: 0, conn: 'connected', ice: 'connected', dtlsState: 'connected',
    statsSampleStartMs: t - 12, statsSampleEndMs: t - 2,
    inbound: [video(frames, w, h)], outbound: [], remoteInbound: [],
  }], tracks: [],
});
const changed = (aWidth, aHeight, bWidth, bHeight) =>
  rates(sample(10000, 100, aWidth, aHeight), sample(12000, 112, bWidth, bHeight));
const noFull = (r) => {
  assert.equal(hasConfirmedFullVideo(r), false);
  assert.ok(!r.confirmedVideoInRes.includes('640x480'));
};

test('upscale from 320x240 to 640x480 cannot claim all newly decoded frames were full resolution', () => {
  const r = changed(320, 240, 640, 480);
  assert.ok(r.confirmedVideoFps > 1, 'frames really increased; only resolution proof is ambiguous');
  noFull(r);
});

test('a newly reported 640x480 dimension with absent earlier dimensions is not full-resolution proof', () => {
  for (const [w, h] of [[undefined, undefined], [0, 0], [640, undefined]]) {
    noFull(changed(w, h, 640, 480));
  }
});

test('a change in only width or only height does not inherit the final 640x480 dimensions', () => {
  noFull(changed(320, 480, 640, 480));
  noFull(changed(640, 240, 640, 480));
});

test('downscale from full resolution to low resolution is not confirmed as continuous low-res decoding', () => {
  const r = changed(640, 480, 320, 240);
  assert.ok(r.confirmedVideoFps > 1);
  assert.deepEqual(r.confirmedVideoInRes, []);
});

test('stable full-resolution stream with increasing decoded frames remains accepted', () => {
  const r = changed(640, 480, 640, 480);
  assert.equal(hasConfirmedVideo(r), true);
  assert.equal(hasConfirmedFullVideo(r), true);
  assert.deepEqual(r.confirmedVideoInRes, ['640x480']);
});

test('stable low-resolution stream can prove video but not 640x480 recovery', () => {
  const r = changed(320, 240, 320, 240);
  assert.equal(hasConfirmedVideo(r), true);
  noFull(r);
  assert.deepEqual(r.confirmedVideoInRes, ['320x240']);
});

test('same 640x480 size with no new decoded frames cannot pass', () => {
  const a = sample(10000, 100, 640, 480);
  const b = sample(12000, 100, 640, 480);
  const r = rates(a, b);
  assert.equal(hasConfirmedVideo(r), false);
  noFull(r);
});

test('invalid and noninteger final dimensions never prove full resolution', () => {
  for (const [w,h] of [[640.5,480],['640',480],[640,NaN],[640,0],[Infinity,480]]) {
    noFull(changed(w, h, w, h));
  }
});
