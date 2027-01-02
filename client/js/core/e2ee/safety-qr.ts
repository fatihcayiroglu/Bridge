// client/js/core/e2ee/safety-qr.ts — D10-30-10 QR-based E2EE safety-code verification.
// Encodes an E2EE safety code locally into a scannable ISO/IEC 18004 QR code (SVG path)
// without sending the safety code to any server, and verifies scanned QR payloads in constant time.

const PAYLOAD_PREFIX = 'bridge-safety:v1:';

/** Normalize a human-readable safety code (digits separated by spaces/dashes) to bare digits. */
export function normalizeSafetyCode(code: string): string {
  return code.replace(/[\s-]+/g, '').trim();
}

/** Build the canonical QR payload for an E2EE safety code, or null if invalid. */
export function encodeSafetyQrPayload(safetyCode: string): string | null {
  const digits = normalizeSafetyCode(safetyCode);
  if (!/^\d{12,120}$/.test(digits)) return null;
  return `${PAYLOAD_PREFIX}${digits}`;
}

/** Parse a scanned QR payload back into normalized safety-code digits, or null if invalid. */
export function parseSafetyQrPayload(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PAYLOAD_PREFIX)) return null;
  const digits = trimmed.slice(PAYLOAD_PREFIX.length);
  if (!/^\d{12,120}$/.test(digits)) return null;
  return digits;
}

/** Constant-time comparison between a local safety code and a scanned QR payload. */
export function matchesSafetyQr(localSafetyCode: string, scannedPayload: string): boolean {
  const expected = normalizeSafetyCode(localSafetyCode);
  const actual = parseSafetyQrPayload(scannedPayload);
  if (!actual || expected.length !== actual.length || expected.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return diff === 0;
}

// ── Minimal ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..6) ──────────
// Capacity (bytes, Level L): V1=17, V2=32, V3=53, V4=78, V5=106, V6=134.
// Bridge safety payloads (`bridge-safety:v1:<60 digits>` ≈ 77 bytes) fit comfortably in V4..V6.

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: number;
  align: readonly number[];
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecPerBlock: 7, blocks: 1, align: [] },
  { version: 2, size: 25, dataCodewords: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
];

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
function gfMul(a: number, b: number): number {
  let res = 0;
  let x = a;
  let y = b;
  while (y > 0) {
    if (y & 1) res ^= x;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
    y >>= 1;
  }
  return res;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!;
      next[j + 1] ^= gfMul(poly[j]!, root);
    }
    poly = next;
    root = gfMul(root, 2);
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Mode 0100 (Byte), 8-bit length (valid for Versions 1..9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCodewords * 8;
  const term = Math.min(4, totalDataBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!;
    data[idx++] = v;
  }
  const pads = [0xec, 0x11];
  for (let p = 0; idx < spec.dataCodewords; p++) {
    data[idx++] = pads[p & 1]!;
  }

  // Split into equal blocks (Versions 1..6 Level L all have equal block sizes)
  const blockLen = spec.dataCodewords / spec.blocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = data.subarray(b * blockLen, (b + 1) * blockLen);
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }

  const out = new Uint8Array(spec.dataCodewords + spec.blocks * spec.ecPerBlock);
  let pos = 0;
  for (let i = 0; i < blockLen; i++) {
    for (let b = 0; b < spec.blocks; b++) out[pos++] = dataBlocks[b]![i]!;
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) out[pos++] = ecBlocks[b]![i]!;
  }
  return out;
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
  svgPath: string;
}

/** Generate a scannable QR code matrix + compact SVG path (1 unit per module, with 4-module quiet zone in viewBox). */
export function renderQrMatrix(payload: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(payload);
  // Byte mode overhead is 4 + 8 = 12 bits (2 bytes)
  const spec = VERSIONS.find((v) => bytes.length + 2 <= v.dataCodewords);
  if (!spec || bytes.length === 0) return null;

  const size = spec.size;
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const set = (x: number, y: number, dark: boolean, fn = true) => {
    modules[y * size + x] = dark ? 1 : 0;
    if (fn) isFunc[y * size + x] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns
  for (const cy of spec.align) {
    for (const cx of spec.align) {
      if (isFunc[cy * size + cx]) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }

  // Reserve format info strips + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8 * size + i] = 1;
      isFunc[i * size + 8] = 1;
    }
  }
  for (let i = size - 8; i < size; i++) {
    isFunc[8 * size + i] = 1;
    isFunc[i * size + 8] = 1;
  }
  set(8, size - 8, true);

  // Place data bits in upward/downward 2-column zig-zag
  const codewords = buildCodewords(bytes, spec);
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (isFunc[y * size + x]) continue;
        const bit = bitIdx < totalBits ? ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) : 0;
        bitIdx++;
        // Mask pattern 0: (x + y) % 2 === 0
        const masked = bit ^ ((x + y) % 2 === 0 ? 1 : 0);
        modules[y * size + x] = masked;
      }
    }
  }

  // Format information for ECC Level L (01) + Mask 0 (000) -> 0b01000
  // Precomputed BCH(15,5) + XOR mask 0x5412 = 0x77c4
  const fmt = 0x77c4;
  const fmtBit = (i: number) => ((fmt >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, fmtBit(i));
  set(8, 7, fmtBit(6));
  set(8, 8, fmtBit(7));
  set(7, 8, fmtBit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, fmtBit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, fmtBit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, fmtBit(i));

  // Build compact SVG path (quiet zone offset = 4)
  const parts: string[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y * size + x]) {
        parts.push(`M${x + 4},${y + 4}h1v1h-1z`);
      }
    }
  }
  return { version: spec.version, size, modules, svgPath: parts.join('') };
}

/** Convenience helper: safety code -> QR matrix, or null if safety code is not valid digits. */
export function safetyCodeQr(safetyCode: string): QrMatrix | null {
  const payload = encodeSafetyQrPayload(safetyCode);
  return payload ? renderQrMatrix(payload) : null;
}
