// What makes a page vouch for a person, what may be verified at all, and what the federated actor carries.
import { pageVouches, normalizeLink, verifyLink, verificationCode, profileAddresses, LinkVerificationError } from '../lib/linkVerification';
import { actorAttachments, storedLinks } from '../lib/verifiedLinks';

const profiles = profileAddresses('ada', 'https://bridge.example');

describe('verified links', () => {
  it('accepts a link back with rel=me to the profile or the actor, relative or not, or the person’s own code', () => {
    expect(pageVouches('<a href="https://bridge.example/profile/ada" rel="me">x</a>', 'https://ada.example/', profiles, 'c')).toBe(true);
    expect(pageVouches("<link rel='me' href='https://BRIDGE.example/api/federation/users/ada/'>", 'https://ada.example/', profiles, 'c')).toBe(true);
    expect(pageVouches('<a rel="me" href="/profile/ada">x</a>', 'https://bridge.example/elsewhere', profiles, 'c')).toBe(true);
    expect(pageVouches('<meta content="c" name="Bridge-Verification">', 'https://ada.example/', profiles, 'c')).toBe(true);
  });

  it('refuses a link without rel=me, to someone else, a different host, a broken address, or another code', () => {
    for (const html of [
      '<a href="https://bridge.example/profile/ada">x</a>',
      '<a rel="me" href="https://bridge.example/profile/adam">x</a>',
      '<a rel="me" href="https://evil.example/profile/ada">x</a>',
      '<a rel="me" href="http://[bad">x</a>',
      '<a rel="me">x</a>',
      '<meta name="bridge-verification" content="d">',
      '<meta name="description" content="c">',
      '',
    ]) expect(pageVouches(html, 'https://ada.example/', profiles, 'c')).toBe(false);
  });

  it('verifies only http(s) addresses without a name or password in them, and drops the fragment', () => {
    expect(normalizeLink(' https://ada.example/a#b ')).toBe('https://ada.example/a');
    for (const bad of ['ftp://ada.example', 'not a link', 'https://u:p@ada.example', 'https://u@ada.example', 'x'.repeat(2001), null]) {
      expect(() => normalizeLink(bad)).toThrow(LinkVerificationError);
    }
  });

  it('gives each account its own code, the same every time', () => {
    expect(verificationCode('a', 's')).toBe(verificationCode('a', 's'));
    expect(verificationCode('a', 's')).not.toBe(verificationCode('b', 's'));
    expect(verificationCode('a', 's')).not.toBe(verificationCode('a', 't'));
    expect(verificationCode('a', 's')).toMatch(/^[\w-]{24}$/);
  });

  it('reads at most 256 KiB and says why a page could not be used', async () => {
    const code = verificationCode('u1');
    const big = `${'x'.repeat(300 * 1024)}<meta name="bridge-verification" content="${code}">`;
    const page = (body: string, type = 'text/html', status = 200) => jest.fn(async () => new Response(body, { status, headers: { 'content-type': type } }));
    await expect(verifyLink('https://a.example/', 'ada', 'u1', page(big) as never)).rejects.toMatchObject({ code: 'LINK_NOT_VOUCHED' });
    await expect(verifyLink('https://a.example/', 'ada', 'u1', page(`<meta name="bridge-verification" content="${code}">`) as never)).resolves.toBeUndefined();
    await expect(verifyLink('https://a.example/', 'ada', 'u1', page('', 'text/html', 500) as never)).rejects.toMatchObject({ code: 'LINK_UNREACHABLE', status: 422 });
    await expect(verifyLink('https://a.example/', 'ada', 'u1', page('{}', 'application/json') as never)).rejects.toMatchObject({ code: 'LINK_NOT_HTML' });
    await expect(verifyLink('https://a.example/', 'ada', 'u1', jest.fn(async () => { throw new Error('ssrf'); }) as never)).rejects.toMatchObject({ code: 'LINK_UNREACHABLE' });
    await expect(verifyLink('https://a.example/', 'ada', 'u1', jest.fn(async () => new Response(null, { headers: { 'content-type': 'text/html' } })) as never)).rejects.toMatchObject({ code: 'LINK_NOT_VOUCHED' });
  });

  it('keeps only well-formed stored links, at most five, and escapes them for the federated actor', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ url: `https://p${i}.example/`, verifiedAt: i }));
    expect(storedLinks([...many, { url: 1 }, null, { url: 'https://x.example', verifiedAt: 1.5 }])).toHaveLength(5);
    expect(storedLinks('nope')).toEqual([]);
    expect(actorAttachments([{ url: 'https://a.example/?q="<x>&y', verifiedAt: 1 }])).toEqual([{
      type: 'PropertyValue', name: 'a.example',
      value: '<a href="https://a.example/?q=&quot;&lt;x>&amp;y" rel="me nofollow noopener noreferrer" target="_blank">a.example</a>',
    }]);
  });
});
