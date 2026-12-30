// Packages for the tests of the marketplace, signed as scripts/marketplace/package.mjs signs them, and a small real WebAssembly module.
import crypto from 'crypto';
import { packageMessage, publisherMessage } from '../../lib/marketplace/package';

export function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  const sign = (bytes: Buffer): string => crypto.sign(null, bytes, privateKey).toString('base64url');
  return {
    publicKey: raw,
    proof: (userId: string, handle: string) => sign(publisherMessage(userId, handle, raw)),
    signed: (doc: unknown) => { const text = typeof doc === 'string' ? doc : JSON.stringify(doc); return { package: text, signature: sign(packageMessage(Buffer.from(text))) }; },
  };
}

// ── a small assembler (as in tests/wasm-plugin-host.test.ts) ──
const u32 = (n: number): number[] => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const str = (s: string): number[] => { const b = [...Buffer.from(s)]; return [...u32(b.length), ...b]; };
const vec = (items: number[][]): number[] => [...u32(items.length), ...items.flat()];
const section = (id: number, b: number[]): number[] => [id, ...u32(b.length), ...b];
const signed = (n: number): number[] => { const out: number[] = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { out.push(b); return out; } out.push(b | 0x80); } };
const c = (n: number): number[] => [0x41, ...signed(n)];

/** On every event it asks for capability `cap` with `request`. */
export function askingModule(cap: number, request: unknown, imports = 'cap_call'): string {
  const text = JSON.stringify(request);
  const code = [...c(cap), ...c(64), ...c(Buffer.byteLength(text)), ...c(4096), ...c(1024), 0x10, 0x00];
  const body = [...vec([]), ...code, 0x0b];
  const bytes = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec([[0x60, ...u32(1), 0x7f, ...u32(1), 0x7f], [0x60, ...u32(5), 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, ...u32(1), 0x7f]])),
    ...section(2, vec([[...str('env'), ...str('memory'), 0x02, 0x01, 1, 4], [...str('env'), ...str(imports), 0x00, 1]])),
    ...section(3, vec([[0]])),
    ...section(7, vec([[...str('on_event'), 0x00, 1]])),
    ...section(10, vec([[...u32(body.length), ...body]])),
    ...section(11, vec([[0x00, ...c(64), 0x0b, ...str(text)]])),
  ]);
  return Buffer.from(bytes).toString('base64');
}

export const base = (id: string, version = '1.0.0') => ({ format: 'bridge-package', formatVersion: 1, id, version, name: 'A name', summary: 'What it is', license: 'MIT' });
export const theme = (id: string, version?: string, over = {}) => ({ ...base(id, version), kind: 'theme', category: 'dark', tags: ['calm'], content: { look: { format: 'bridge-appearance', version: 1, theme: 'midnight', accent: '#aa3366', colors: { background: '#101014' } } }, ...over });
export const plugin = (id: string, version?: string, over = {}) => ({
  ...base(id, version), kind: 'plugin', category: 'fun', permissions: ['messages:read', 'messages:send'],
  content: { bridgeApi: 1, hooks: ['message:created'], wasm: askingModule(1, { action: 'action:sendMessage', payload: {} }) }, ...over,
});
export const game = (id: string, version?: string, over = {}) => ({ ...base(id, version), kind: 'game', category: 'puzzle', permissions: ['presence:write'], content: { gameId: id }, ...over });
export const template = (id: string, version?: string, over = {}) => ({ ...base(id, version), kind: 'template', category: 'gaming', content: { icon: '🎲', categories: [{ name: 'Start', channels: [{ name: 'hello', type: 'text', topic: '' }, { name: 'talk', type: 'voice', topic: '' }] }] }, ...over });
