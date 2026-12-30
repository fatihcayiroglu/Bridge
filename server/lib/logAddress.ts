// server/lib/logAddress.ts — an address in a log line only says which network it was: enough to see one network causing trouble, too
// little to point at one connection. Bans, which need the whole address, keep it where they are kept and shown to administrators.
import { isIPv4, isIPv6 } from 'node:net';

export function networkForLog(address: unknown): string {
  if (typeof address !== 'string') return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;
  if (isIPv4(mapped)) return `${mapped.split('.').slice(0, 3).join('.')}.0/24`;
  if (!isIPv6(mapped)) return 'unknown';
  const [left = '', right] = mapped.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = right === undefined ? head : [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return `${groups.slice(0, 3).map((group) => (parseInt(group, 16) || 0).toString(16)).join(':')}::/48`;
}
