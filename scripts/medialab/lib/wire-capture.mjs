// Optional MEDIA-11/IMP-04 *passive* packet capture. Captures first 96 bytes
// only; it still contains IP addresses and potentially sensitive headers.
// Opt-in only, never silently degrade to an unobserved success.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// Check that tcpdump wrote a structurally complete, nonempty classic PCAP
// before publishing metadata. This is NOT proof that it captured the ICE path
// or that media/feedback was decoded or processed.
function inspectCaptureFile(file) {
  const stat = fs.statSync(file);
  if (stat.size < 24 + 16 || stat.size > 512 * 1024 * 1024) throw new Error('empty or oversized wire capture: no complete PCAP record');
  const fd = fs.openSync(file, 'r');
  const header = Buffer.alloc(24), rh = Buffer.alloc(16);
  const read = (buf, pos) => fs.readSync(fd, buf, 0, buf.length, pos) === buf.length;
  try {
    if (!read(header, 0)) throw new Error('truncated PCAP global header');
    const magic = header.subarray(0,4).toString('hex');
    if (!['d4c3b2a1','a1b2c3d4','4d3cb2a1','a1b23c4d'].includes(magic)) throw new Error('invalid PCAP magic');
    const little = magic === 'd4c3b2a1' || magic === '4d3cb2a1';
    const nano = magic === '4d3cb2a1' || magic === 'a1b23c4d';
    const u16 = (b,p) => little ? b.readUInt16LE(p) : b.readUInt16BE(p);
    const u32 = (b,p) => little ? b.readUInt32LE(p) : b.readUInt32BE(p);
    if (u16(header,4) !== 2 || u16(header,6) !== 4) throw new Error('invalid PCAP version');
    if (u32(header,16) !== 96) throw new Error('unexpected PCAP snaplen; requested 96');
    if (![1,101,113,276].includes(u32(header,20) & 0xffff)) throw new Error('unsupported PCAP link type');
    let offset = 24, records = 0;
    while (offset < stat.size) {
      if (stat.size - offset < 16 || !read(rh, offset)) throw new Error('truncated PCAP record header');
      const fraction = u32(rh,4), cap = u32(rh,8), original = u32(rh,12);
      if (fraction >= (nano ? 1_000_000_000 : 1_000_000) || cap === 0 || cap > 96 || cap > original || cap > stat.size - offset - 16) {
        throw new Error('invalid or truncated PCAP record');
      }
      offset += 16 + cap; records++;
    }
    if (records === 0) throw new Error('empty PCAP: no captured packet records');
    return {bytes:stat.size, records};
  } finally { fs.closeSync(fd); }
}

export async function startReceiverCapture({ lab, index = 1, spawnProcess = spawn, checkTool = true }) {
  if (!lab?.workDir || !lab?.net?.clients?.get(index)?.ns) throw new Error('receiver netns must exist before packet capture');
  if (checkTool && spawnSync('sh', ['-c', 'command -v tcpdump >/dev/null 2>&1']).status !== 0) {
    throw new Error('IMP04_WIRE_CAPTURE=1 requires tcpdump; cannot generate complete evidence');
  }
  const netns = lab.net.clients.get(index).ns;
  const file = path.join(lab.workDir, `media11-${netns}-wire.pcap`);
  if (fs.existsSync(file)) throw new Error(`refusing to overwrite existing evidence ${file}`);
  const proc = spawnProcess('ip', ['netns', 'exec', netns, 'tcpdump', '-i', 'any', '-s', '96', '-U', '-Z', 'root', '-w', file, 'udp'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let stopped = false;
  let exitedEarly = false;
  proc.once('exit', () => { if (!stopped) exitedEarly = true; });
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => fail(new Error('tcpdump readiness timeout')), 10_000);
      function done(fn, value) { clearTimeout(timer); proc.stderr?.off('data', onData); proc.off('error', onError); proc.off('exit', onExit); fn(value); }
      function fail(e) { done(reject, e); }
      function onData(b) {
        output = (output + b.toString()).slice(-1500);
        if (output.includes('listening on')) done(resolve);
        if (/permission denied|no such device|not found/i.test(output)) fail(new Error(`tcpdump cannot capture: ${output.trim()}`));
      }
      function onError(e) { fail(e); }
      function onExit(code) { fail(new Error(`tcpdump exited before capture ready: ${code} ${output}`)); }
      proc.stderr?.on('data', onData);
      proc.once('error', onError);
      proc.once('exit', onExit);
    });
  } catch (err) { proc.kill('SIGTERM'); throw err; }
  const startedAt = Date.now();
  return {
    file, startedAt,
    async stop() {
      if (stopped) throw new Error('capture stop called twice');
      if (exitedEarly || proc.exitCode !== null || proc.signalCode !== null) throw new Error('tcpdump exited before diagnostic finished; evidence incomplete');
      stopped = true;
      const closed = new Promise((resolve) => {
        proc.once('close', (code, signal) => resolve({code, signal}));
      });
      if (!proc.kill('SIGINT')) throw new Error('tcpdump stop signal failed; evidence incomplete');
      let timeout;
      try {
        const {code, signal} = await Promise.race([closed, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('tcpdump shutdown timeout')), 5_000); })]);
        if (!(code === 0 || (code === null && signal === 'SIGINT'))) {
          throw new Error(`tcpdump exited abnormally during shutdown (code=${code}, signal=${signal}); evidence incomplete`);
        }
      } catch (err) { proc.kill('SIGKILL'); throw err; }
      finally { clearTimeout(timeout); }
      const {bytes, records} = inspectCaptureFile(file);
      const evidence = { file, startedAt, stoppedAt: Date.now(), bytes, records, clientIndex: index, netns, interface: 'any', snaplen: 96 };
      fs.writeFileSync(path.join(lab.workDir, `media11-${netns}-wire.meta.json`), JSON.stringify(evidence, null, 2));
      return evidence;
    },
  };
}
