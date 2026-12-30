// Creates an account with two-factor authentication on a disposable loopback lab server and
// prints what tests/live_sign_in.rs needs as environment assignments:
//   env $(node scripts/two-factor-fixture.mjs http://127.0.0.1:3411) cargo test --test live_sign_in
import { createHmac, randomBytes } from 'node:crypto';

const base = process.argv[2] ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)) throw new Error('a loopback lab URL, please');

const post = async (path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
};

/** RFC 6238 with the usual parameters: SHA-1, 30 s, six digits. */
function totp(secret) {
  const bits = [...secret.replace(/=+$/, '')].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(step).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const username = `s2f${randomBytes(5).toString('hex')}`;
const password = `T2f!${randomBytes(12).toString('hex')}`;
const account = await post('/api/v1/register', { username, password, displayName: 'Two Factor', email: `${username}@gpui-client.test`, birthDate: '1990-01-01' });
const Authorization = `Bearer ${account.token}`;
const csrf = await fetch(`${base}/api/csrf-token`, { headers: { Authorization } }).then(r => r.json());
const auth = {
  Authorization,
  'X-CSRF-Token': csrf.csrfToken ?? csrf.token,
  'X-Bridge-Step-Up': account.stepUp.grants['account-security'],
};
const { secret } = await post('/api/2fa/setup', {}, auth);
const { backupCodes } = await post('/api/2fa/verify', { code: totp(secret) }, auth);
console.log(`BRIDGE_2FA_USER=${username} BRIDGE_2FA_PASSWORD=${password} BRIDGE_2FA_CODE=${backupCodes[0]}`);
