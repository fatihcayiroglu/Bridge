// G1: pixel comparison of frame dumps written by the fork (GPUI_FRAME_DUMP, 32-bit BGRA BMP).
// usage: node g1-bmpdiff.mjs <a.bmp> <b.bmp>
// Prints: size, sha256 of each pixel block, the count of differing pixels and the largest per-channel delta.
// Exit code 0 when the images are pixel-identical, 1 when they differ or cannot be compared.
import fs from 'node:fs';
import crypto from 'node:crypto';

const [a, b] = process.argv.slice(2).map((f) => fs.readFileSync(f));
const info = (buf) => ({ off: buf.readUInt32LE(10), w: buf.readInt32LE(18), h: buf.readInt32LE(22), bpp: buf.readUInt16LE(28) });
const ia = info(a), ib = info(b);
const pa = a.subarray(ia.off), pb = b.subarray(ib.off);
const hash = (p) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
if (ia.w !== ib.w || ia.h !== ib.h || ia.bpp !== 32 || ib.bpp !== 32 || pa.length !== pb.length) {
  console.log(`MISMATCH_SHAPE a=${ia.w}x${ia.h}x${ia.bpp} b=${ib.w}x${ib.h}x${ib.bpp}`);
  process.exit(1);
}
let differing = 0, maxDelta = 0;
for (let i = 0; i < pa.length; i += 4) {
  let d = 0;
  for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(pa[i + c] - pb[i + c]));
  if (d) { differing++; maxDelta = Math.max(maxDelta, d); }
}
console.log(`size=${ia.w}x${ia.h} a=${hash(pa)} b=${hash(pb)} differingPixels=${differing} maxChannelDelta=${maxDelta} ${differing ? 'DIFFERENT' : 'IDENTICAL'}`);
process.exit(differing ? 1 : 0);
