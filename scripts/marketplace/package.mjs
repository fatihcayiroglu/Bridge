#!/usr/bin/env node
// Makes and signs packages for the marketplace of Bridge (docs/MARKETPLACE.md). Needs nothing but Node.
//   node scripts/marketplace/package.mjs keygen KEYFILE                        a new signing key; prints the public one
//   node scripts/marketplace/package.mjs proof KEYFILE USER_ID HANDLE          what PUT /api/marketplace/publisher asks for
//   node scripts/marketplace/package.mjs pack MANIFEST.json OUT.bridge [MODULE.wasm]
//   node scripts/marketplace/package.mjs sign KEYFILE PACKAGE.bridge           what POST /api/marketplace/packages asks for
//   node scripts/marketplace/package.mjs verify PUBLIC_KEY SIGNED.json
// Nothing is sent anywhere. Whoever has the key file can publish in your name: it is written so that only you can read it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const die = (why) => { console.error(why); process.exit(2); };
const packageMessage = (bytes) => Buffer.concat([Buffer.from('bridge-package/v1\n'), bytes]);
export const publicOf = (key) => crypto.createPublicKey(key).export({ format: 'jwk' }).x;

function readKey(file) {
  const key = crypto.createPrivateKey(fs.readFileSync(file));
  if (key.asymmetricKeyType !== 'ed25519') die(`${file} is not an Ed25519 key`);
  return key;
}

const commands = {
  keygen(file) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    // Never over an existing key: what it signed could not be updated any more.
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    return { publicKey: publicOf(privateKey) };
  },
  proof(file, userId, handle) {
    const key = readKey(file);
    const publicKey = publicOf(key);
    const proof = crypto.sign(null, Buffer.from(`bridge-publisher/v1\n${userId}\n${handle}\n${publicKey}`), key).toString('base64url');
    return { handle, publicKey, proof };
  },
  pack(manifest, out, module) {
    const doc = { format: 'bridge-package', formatVersion: 1, ...JSON.parse(fs.readFileSync(manifest, 'utf8')) };
    if (module) doc.content = { ...doc.content, wasm: fs.readFileSync(module).toString('base64') };
    const text = JSON.stringify(doc, null, 2);
    fs.writeFileSync(out, text);
    return { id: doc.id, version: doc.version, bytes: Buffer.byteLength(text), digest: crypto.createHash('sha256').update(text).digest('hex') };
  },
  sign(file, input) {
    const bytes = fs.readFileSync(input);
    return { package: bytes.toString('utf8'), signature: crypto.sign(null, packageMessage(bytes), readKey(file)).toString('base64url') };
  },
  verify(publicKey, file) {
    const { package: text, signature } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    const valid = crypto.verify(null, packageMessage(Buffer.from(text, 'utf8')), key, Buffer.from(signature, 'base64url'));
    if (!valid) process.exitCode = 1;
    return { valid };
  },
};
const NEEDS = { keygen: 1, proof: 3, pack: 2, sign: 2, verify: 2 };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name, ...args] = process.argv.slice(2);
  if (!NEEDS[name] || args.length < NEEDS[name]) die('keygen KEY | proof KEY USER_ID HANDLE | pack MANIFEST OUT [WASM] | sign KEY PACKAGE | verify PUBLIC_KEY SIGNED');
  console.log(JSON.stringify(commands[name](...args)));
}
