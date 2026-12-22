import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { startReceiverCapture } from './wire-capture.mjs';

const lab = (dir) => ({workDir:dir,net:{clients:new Map([[1,{ns:'ml1'}]])}});
const inTemp = async (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bridge-wire-test-'));
  try { await fn(dir); } finally { fs.rmSync(dir,{recursive:true,force:true}); }
};
function samplePcap() {
  const gh=Buffer.alloc(24); gh.writeUInt32LE(0xa1b2c3d4,0); gh.writeUInt16LE(2,4); gh.writeUInt16LE(4,6); gh.writeUInt32LE(96,16); gh.writeUInt32LE(1,20);
  const frame=Buffer.alloc(54); frame.writeUInt16BE(0x0800,12); frame[14]=0x45; frame[23]=17; frame.writeUInt16BE(40,16); frame.writeUInt16BE(20,14+20+4);
  const record=Buffer.alloc(16); record.writeUInt32LE(1,0); record.writeUInt32LE(frame.length,8); record.writeUInt32LE(frame.length,12);
  return Buffer.concat([gh,record,frame]);
}
const fakeSpawn = (mode='normal') => (cmd,args) => {
  assert.equal(cmd,'ip');
  assert.deepEqual(args.slice(0,4),['netns','exec','ml1','tcpdump']);
  assert.ok(args.includes('96')); assert.ok(args.includes('any'));
  const proc = new EventEmitter(); proc.stderr = new EventEmitter(); proc.exitCode = null; proc.signalCode = null;
  proc.kill = (signal) => { const code = mode === 'bad-stop-exit' ? 17 : 0; proc.exitCode=code; queueMicrotask(() => proc.emit('close', code, null)); return true; };
  const file = args[args.indexOf('-w')+1];
  queueMicrotask(() => {
    if (mode === 'early-exit') { proc.exitCode = 1; proc.emit('exit',1); return; }
    const captured = samplePcap();
    if (mode === 'wrong-snaplen') captured.writeUInt32LE(65535,16);
    if (mode === 'bad-magic') captured.writeUInt32LE(0,0);
    const withBadTail = Buffer.concat([captured,Buffer.from([1,2,3,4,5])]);
    fs.writeFileSync(file, mode === 'header-only' ? captured.subarray(0,24) :
      mode === 'truncated-record' ? captured.subarray(0,-1) :
      mode === 'bad-tail' ? withBadTail : captured);
    proc.stderr.emit('data',Buffer.from('tcpdump: listening on any, link-type LINUX_SLL2'));
    if (mode === 'dies-later') queueMicrotask(() => { proc.exitCode=1; proc.emit('exit',1); });
  });
  return proc;
};
test('captures only after receiver netns exists', async () => inTemp(async (dir) => {
  await assert.rejects(() => startReceiverCapture({lab:{workDir:dir,net:{clients:new Map()}},checkTool:false}), /netns/);
}));
test('never overwrites previous capture evidence', async () => inTemp(async (dir) => {
  const file = path.join(dir,'media11-ml1-wire.pcap'); fs.writeFileSync(file,'original');
  await assert.rejects(() => startReceiverCapture({lab:lab(dir),checkTool:false}), /overwrite/);
  assert.equal(fs.readFileSync(file,'utf8'),'original');
}));
test('readiness, stop and metadata use isolated receiver namespace', async () => inTemp(async (dir) => {
  const w = await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn()});
  const result = await w.stop();
  assert.equal(result.bytes,samplePcap().length); assert.equal(result.snaplen,96);
  assert.equal(result.netns,'ml1'); assert.ok(result.stoppedAt>=result.startedAt);
  assert.ok(fs.existsSync(path.join(dir,'media11-ml1-wire.meta.json')));
  await assert.rejects(() => w.stop(), /twice/);
}));
test('fails closed when tcpdump exits before readiness', async () => inTemp(async (dir) => {
  await assert.rejects(() => startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('early-exit')}),/exited before capture/);
}));
test('fails closed when tcpdump exits during run', async () => inTemp(async (dir) => {
  const w = await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('dies-later')});
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(() => w.stop(), /evidence incomplete/);
}));

test('a header-only empty capture is incomplete, not evidence', async () => inTemp(async (dir) => {
  const w=await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('header-only')});
  await assert.rejects(() => w.stop(),/empty|record|incomplete/i);
  assert.equal(fs.existsSync(path.join(dir,'media11-ml1-wire.meta.json')), false);
}));
test('a tcpdump nonzero exit while stopping rejects capture evidence', async () => inTemp(async (dir) => {
  const w=await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('bad-stop-exit')});
  await assert.rejects(() => w.stop(),/exit|incomplete|failed/i);
  assert.equal(fs.existsSync(path.join(dir,'media11-ml1-wire.meta.json')), false);
}));
test('truncated PCAP record rejects capture evidence even when file exists', async () => inTemp(async (dir) => {
  const w=await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('truncated-record')});
  await assert.rejects(() => w.stop(),/truncated|invalid|incomplete/i);
  assert.equal(fs.existsSync(path.join(dir,'media11-ml1-wire.meta.json')), false);
}));

test('misconfigured capture snaplen is not published as expected header evidence', async () => inTemp(async (dir) => {
  const w=await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('wrong-snaplen')});
  await assert.rejects(() => w.stop(),/snaplen/i);
}));
test('invalid PCAP magic cannot be published as capture metadata', async () => inTemp(async (dir) => {
  const w=await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('bad-magic')});
  await assert.rejects(() => w.stop(),/PCAP magic/i);
}));
test('a corrupt trailing PCAP record invalidates otherwise populated capture', async () => inTemp(async (dir) => {
  const w=await startReceiverCapture({lab:lab(dir),checkTool:false,spawnProcess:fakeSpawn('bad-tail')});
  await assert.rejects(() => w.stop(),/truncated PCAP record/i);
}));
