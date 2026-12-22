import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rates } from './analysis.mjs';
import * as media11Gates from './media11-gates.mjs';
const hasConfirmedVideo = (r) => media11Gates.hasConfirmedVideo(r);
const hasConfirmedFullVideo = (r) => media11Gates.hasConfirmedFullVideo(r);

const video = (ssrc, frames, width = 640, height = 480, mid = '1') => ({
  kind: 'video', ssrc, mid, framesDecoded: frames, packetsReceived: frames * 3,
  bytesReceived: frames * 1200, frameWidth: width, frameHeight: height,
});
const pc = (id, streams, conn = 'connected') => ({
  id, conn, inbound: streams, outbound: [], remoteInbound: [],
});
const sample = (t, pcs) => ({ t, pcs: pcs.map((p) => ({ ...p, statsSampleStartMs:t-10, statsSampleEndMs:t-2 })), tracks: [] });

// A fresh RTP stats report can already contain historical decoded frames.
// Those counters are not proof of frames decoded between the two observations.
test('newly observed consumer with old cumulative frames cannot prove recovery', () => {
  const r = rates(sample(0, [pc('recv', [])]), sample(2000, [pc('recv', [video(22, 120)])]));
  assert.ok(r.videoFps > 1, 'historical diagnostic metric still counts the new stream from zero');
  assert.equal(r.confirmedVideoFps, 0);
  assert.deepEqual(r.confirmedVideoInRes, []);
  assert.equal(hasConfirmedVideo(r), false);
  assert.equal(hasConfirmedFullVideo(r), false);
});

test('replaced transport with cumulative counters is not fresh decoding evidence', () => {
  const r = rates(sample(0, [pc('old', [video(1, 400)])]), sample(2000, [pc('new', [video(2, 30)])]));
  assert.equal(r.confirmedVideoFps, 0);
  assert.equal(hasConfirmedFullVideo(r), false);
});

test('fresh decoded frames on the same consumer and transport prove recovery', () => {
  const r = rates(sample(0, [pc('recv', [video(22, 100)])]), sample(2000, [pc('recv', [video(22, 112)])]));
  assert.equal(r.confirmedVideoFps, 6);
  assert.deepEqual(r.confirmedVideoInRes, ['640x480']);
  assert.equal(hasConfirmedVideo(r), true);
  assert.equal(hasConfirmedFullVideo(r), true);
});

test('stale 640x480 consumer cannot claim full resolution while low layer advances', () => {
  const before = sample(0, [pc('recv', [video(22, 100, 640, 480), video(23, 200, 320, 240, '2')])]);
  const after = sample(2000, [pc('recv', [video(22, 100, 640, 480), video(23, 212, 320, 240, '2')])]);
  const r = rates(before, after);
  assert.ok(r.videoInRes.some((v) => v.startsWith('640x480')), 'raw resolution still lists stale stream');
  assert.deepEqual(r.confirmedVideoInRes, ['320x240']);
  assert.equal(hasConfirmedVideo(r), true);
  assert.equal(hasConfirmedFullVideo(r), false);
});

test('counter reset or rollback is not positive evidence', () => {
  const r = rates(sample(0, [pc('recv', [video(22, 100)])]), sample(2000, [pc('recv', [video(22, 12)])]));
  assert.equal(r.confirmedVideoFps, 0);
  assert.deepEqual(r.confirmedVideoInRes, []);
  assert.equal(hasConfirmedVideo(r), false);
});

test('duplicate/non-increasing measurement times cannot manufacture video liveness', () => {
  for (const [before, after] of [[2000,2000],[3000,2000]]) {
    const r = rates(sample(before, [pc('recv', [video(22, 100)])]), sample(after, [pc('recv', [video(22, 130)])]));
    assert.equal(r.confirmedVideoFps, 0);
    assert.deepEqual(r.confirmedVideoInRes, []);
    assert.equal(hasConfirmedVideo(r), false);
  }
});

test('a very slow full-resolution consumer is not considered flowing video', () => {
  const r = rates(sample(0, [pc('recv', [video(22, 100)])]), sample(2000, [pc('recv', [video(22, 101)])]));
  assert.equal(r.confirmedVideoFps, 0.5);
  assert.deepEqual(r.confirmedVideoInRes, []);
  assert.equal(hasConfirmedVideo(r), false);
  assert.equal(hasConfirmedFullVideo(r), false);
});

test('untrusted precomputed videoFps cannot bypass confirmed frame requirements', () => {
  assert.equal(hasConfirmedVideo({videoFps: 40, videoInRes:['640x480@40']}), false);
  assert.equal(hasConfirmedFullVideo({videoFps: 40, videoInRes:['640x480@40']}), false);
});

test('two independently stalled video streams cannot sum to a false flowing-video PASS', () => {
  const old = sample(0, [pc('recv', [video(22, 100, 640, 480), video(23, 100, 320, 240, '2')])]);
  const next = sample(2000, [pc('recv', [video(22, 101, 640, 480), video(23, 101, 320, 240, '2')])]);
  const r = rates(old, next);
  assert.equal(r.confirmedVideoFps, 1, 'aggregate rate is not enough');
  assert.deepEqual(r.confirmedVideoInRes, []);
  assert.equal(hasConfirmedVideo(r), false);
  assert.equal(hasConfirmedFullVideo(r), false);
});
