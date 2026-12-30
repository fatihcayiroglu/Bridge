import { networkForLog } from '../lib/logAddress';

it.each([
  ['203.0.113.77', '203.0.113.0/24'],
  ['::ffff:203.0.113.77', '203.0.113.0/24'],
  ['2001:DB8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1::/48'],
  ['2001:db8::7', '2001:db8:0::/48'],
  ['::1', '0:0:0::/48'],
  ['not an address', 'unknown'],
  [undefined, 'unknown'],
])('%s is written as %s', (address, written) => { expect(networkForLog(address)).toBe(written); });
