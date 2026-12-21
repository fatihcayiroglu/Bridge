// V43: MEDIA-11 video proof uses the actual receiver's getStats interval.
// Batch timestamps can be delayed by other peer connections; an apparently
// healthy FPS derived from them may be a false recovery verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rates } from './analysis.mjs';
import { hasConfirmedVideo, hasConfirmedFullVideo } from './media11-gates.mjs';

const video = (frames, width = 640, height = 480) => ({ kind:'video', ssrc:1234, mid:'v', framesDecoded:frames,
  frameWidth:width, frameHeight:height, packetsReceived:frames*3, bytesReceived:frames*1000 });
const pc = (frames, {start, end, id='receiver', error, conn='connected'}={}) => ({
  id, conn, statsSampleStartMs:start, statsSampleEndMs:end, ...(error?{statsError:error}:{}),
  inbound:[video(frames)], outbound:[], remoteInbound:[],
});
const snapshot = (t, frames, options={}) => ({t,pcs:[pc(frames,{start:options.start??t-10,end:options.end??t-2,...options})],tracks:[]});
const yes = (a,b) => hasConfirmedVideo(rates(a,b));
const full = (a,b) => hasConfirmedFullVideo(rates(a,b));

test('delayed batch completion cannot inflate stale video frames into a MEDIA-11 recovery PASS',()=>{
  // The receiver was sampled at 10 s and 16 s, but the first batch only
  // completed at 14.9 s. 3 frames in 6 seconds is not 1 fps.
  const before=snapshot(14_900,100,{start:9990,end:10000});
  const after=snapshot(16_800,103,{start:15990,end:16000});
  assert.equal(yes(before,after),false);
  assert.equal(full(before,after),false);
});

test('per-PC 4 fps is accepted even when unrelated batch delay makes global FPS too low',()=>{
  const before=snapshot(10_000,100,{start:9990,end:10000});
  const after=snapshot(14_500,104,{start:11990,end:12000});
  const r=rates(before,after);
  assert.equal(r.confirmedVideoFps,2);
  assert.equal(hasConfirmedFullVideo(r),true);
});

test('missing per-connection timestamps cannot prove recovery',()=>{
  const a=snapshot(10_000,100);const b=snapshot(12_000,112);
  delete a.pcs[0].statsSampleStartMs;
  delete b.pcs[0].statsSampleEndMs;
  assert.equal(yes(a,b),false);
});

test('failed getStats cannot be disguised by a healthy video report',()=>{
  const a=snapshot(10_000,100), b=snapshot(12_000,112);
  a.pcs.push(pc(0,{start:9980,end:9985,id:'unknown',error:'getStats-rejected'}));
  assert.equal(yes(a,b),false);
});

test('single receiver getStats failure cannot prove recovery from synthetic frame counters',()=>{
  const a=snapshot(10_000,100),b=snapshot(12_000,112,{error:'getStats-rejected'});
  assert.equal(yes(a,b),false);
});

test('impossible or reversed peer sample intervals cannot prove video',()=>{
  const good=snapshot(10_000,100);
  for (const bad of [
    {start:12010,end:12000},
    {start:11999,end:12010},
    {start:9000,end:12000},
    {start:NaN,end:12000},
    {start:11999,end:Infinity},
  ]) {
    assert.equal(yes(good,snapshot(12_000,112,bad)),false,JSON.stringify(bad));
  }
});

test('a reused or overlapping getStats result cannot be counted as two frame observations',()=>{
  const before=snapshot(10_000,100,{start:9980,end:10000});
  assert.equal(yes(before,snapshot(12_000,112,{start:9990,end:10000})),false);
  assert.equal(yes(before,snapshot(12_000,112,{start:9999,end:12000})),false);
});

test('duplicate peer connection identities cannot claim independent video evidence',()=>{
  const before=snapshot(10_000,100), after=snapshot(12_000,112);
  after.pcs.push(pc(112,{start:11990,end:11998}));
  assert.equal(yes(before,after),false);
  const before2=snapshot(10_000,100),after2=snapshot(12_000,112);
  before2.pcs.push(pc(100,{start:9990,end:9998}));
  assert.equal(yes(before2,after2),false);
});

test('fresh matching per-peer measurements keep full-resolution recovery PASS',()=>{
  const a=snapshot(10_000,100),b=snapshot(12_000,112);
  assert.equal(yes(a,b),true);
  assert.equal(full(a,b),true);
});

test('non-increasing receiver frames and changed transports remain rejected',()=>{
  const a=snapshot(10_000,100),b=snapshot(12_000,100);
  assert.equal(yes(a,b),false);
  const c=snapshot(12_000,112); c.pcs[0].id='replacement';
  assert.equal(yes(a,c),false);
});

test('an old receiver getStats cannot prove video is still flowing at delayed batch completion',()=>{
  const a=snapshot(10_000,100,{start:9990,end:10000});
  const b=snapshot(20_000,112,{start:11990,end:12000}); // eight seconds old
  assert.equal(yes(a,b),false);
});

test('probator padding receiver stats cannot count as decoded video',()=>{
  const a=snapshot(10_000,100),b=snapshot(12_000,112);
  a.pcs[0].inbound[0].mid='probator';
  b.pcs[0].inbound[0].mid='probator';
  assert.equal(yes(a,b),false);
});
