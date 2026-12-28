// client/tests/link-risk.test.ts — links that look like somewhere they are not are said before they open (D10-38-09).
import { describe, expect, it } from 'vitest';
import { linkRisk } from '../js/core/messages/link-risk.ts';

describe('linkRisk', () => {
  it('lets an ordinary https link through', () => {
    expect(linkRisk('https://example.com/a?b=1')).toBeNull();
    expect(linkRisk('https://sub.example.co.uk/')).toBeNull();
    expect(linkRisk('not a url')).toBeNull();
  });

  it('says when a name before an @ hides where the link goes', () => {
    expect(linkRisk('https://bank.example@evil.example/login')).toBe('userinfo');
    expect(linkRisk('https://user:pw@example.com/')).toBe('userinfo');
  });

  it('says when the host is spelled in another script', () => {
    expect(linkRisk('https://xn--pple-43d.com/')).toBe('lookalike');
    // Latin a and Cyrillic а in one name: the parser keeps punycode, what was typed keeps the letters.
    expect(linkRisk(new URL('https://pаypal.com/').href, 'https://pаypal.com/')).toBe('lookalike');
  });

  it('reads the letters of the host as shown: another script, or two scripts in one name', () => {
    expect(linkRisk(new URL('https://пример.рф/').href, 'https://пример.рф/')).toBe('lookalike');
    // An ASCII address shown with letters of two scripts (Latin and Greek, Latin and Han) is not what it seems.
    expect(linkRisk('https://example.com/', 'https://αpple.com/')).toBe('lookalike');
    expect(linkRisk('https://example.com/', 'https://例子example.com/')).toBe('lookalike');
    expect(linkRisk('https://example.com/', 'https://пример.com/')).toBe('lookalike');
    expect(linkRisk('https://example.com/', 'example.com')).toBeNull();
  });

  it('says when the link is an IP address or not encrypted', () => {
    expect(linkRisk('https://192.168.1.10/')).toBe('address');
    expect(linkRisk('https://[2001:db8::1]/')).toBe('address');
    expect(linkRisk('http://example.com/')).toBe('plain');
    expect(linkRisk('http://localhost:3000/')).toBeNull();
  });
});
