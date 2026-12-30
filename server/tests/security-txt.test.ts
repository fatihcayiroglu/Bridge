// server/tests/security-txt.test.ts — /.well-known/security.txt (RFC 9116, directive 44).
import { securityTxt, parseContacts, PROJECT_ADVISORIES } from '../lib/securityTxt';

const NOW = Date.parse('2027-01-01T00:00:00Z');

describe('security.txt', () => {
  it('always has a contact and an expiry within a year, so a hole in Bridge can be reported', () => {
    const text = securityTxt({}, NOW);
    expect(text).toContain(`Contact: ${PROJECT_ADVISORIES}`);
    const expires = Date.parse(/Expires: (.+)/.exec(text)![1]);
    expect(expires).toBeGreaterThan(NOW);
    expect(expires - NOW).toBeLessThan(366 * 86_400_000);
    expect(text.endsWith('\n')).toBe(true);
  });

  it("names the operator's contacts, key, policy, languages and canonical address", () => {
    const text = securityTxt({ SECURITY_CONTACT: 'mailto:security@chat.example, https://chat.example/report', SECURITY_ENCRYPTION: 'https://chat.example/key.asc',
      SECURITY_POLICY: 'https://chat.example/policy', SECURITY_LANGUAGES: 'tr, en', INSTANCE_URL: 'https://chat.example/' }, NOW);
    expect(text.split('\n').filter((l) => l.startsWith('Contact: '))).toEqual(['Contact: mailto:security@chat.example', 'Contact: https://chat.example/report']);
    expect(text).toContain('Encryption: https://chat.example/key.asc');
    expect(text).toContain('Policy: https://chat.example/policy');
    expect(text).toContain('Preferred-Languages: tr, en');
    expect(text).toContain('Canonical: https://chat.example/.well-known/security.txt');
    expect(text).not.toContain(PROJECT_ADVISORIES);
  });

  it('publishes no plain-HTTP key or canonical address, and refuses a contact that is not a URI', () => {
    const text = securityTxt({ SECURITY_ENCRYPTION: 'http://x/key', INSTANCE_URL: 'http://localhost:3001' }, NOW);
    expect(text).not.toMatch(/Encryption|Canonical/);
    expect(() => parseContacts('security@chat.example')).toThrow(/not a mailto/);
    expect(parseContacts('tel:+90-212-000-0000')).toEqual(['tel:+90-212-000-0000']);
  });
});
