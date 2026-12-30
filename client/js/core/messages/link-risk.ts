// client/js/core/messages/link-risk.ts — what about a link in a message should be said before it is opened (D10-38-09).
//
// The server does not judge links and nothing here claims a site is safe. These are the shapes that make a link look
// like somewhere it is not, which a person cannot see at a glance: a name before an `@` (https://bank.example@other.site),
// a host spelled in another script (xn-- punycode, or letters of several scripts), a bare IP address, or a plain http
// link that anyone on the way can change. A link with none of these opens as before.

export type LinkRisk = 'userinfo' | 'lookalike' | 'address' | 'plain';

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** The scripts the letters of a host belong to, digits and signs left out. */
function scripts(host: string): Set<string> {
  const found = new Set<string>();
  for (const ch of host) {
    if (/[\p{Script=Latin}]/u.test(ch)) found.add('latin');
    else if (/[\p{Script=Cyrillic}]/u.test(ch)) found.add('cyrillic');
    else if (/[\p{Script=Greek}]/u.test(ch)) found.add('greek');
    else if (/\p{L}/u.test(ch)) found.add('other');
  }
  return found;
}

/** The first thing worth saying about this link, or null. `href` is the address as it will be opened. */
export function linkRisk(href: string, shown = href): LinkRisk | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (url.username || url.password) return 'userinfo';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // The URL parser turns a host in another script into punycode, so the letters are read from what is shown as typed.
  const typed = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#:]+)/i.exec(shown)?.[1] ?? host;
  if (host.split('.').some((label) => label.startsWith('xn--')) || scripts(typed).size > 1) return 'lookalike';
  if (IPV4.test(host) || host.includes(':')) return 'address';
  if (url.protocol === 'http:' && host !== 'localhost') return 'plain';
  return null;
}

